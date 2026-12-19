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
vi.mock("@/lib/local-cache", () => ({ useCachedLoad: () => ({ data: { folders: [] } }) }));
vi.mock("@/lib/auth", () => ({ useAuth: () => ({ role: "member" }) }));
const { HelperSetup, workOf } = await import("./HelperStep");

it("uses the video worker's report instead of asking for a speech helper update or test", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const render = () => act(async () => root.render(<HelperSetup device="pc" />));
  try {
    await render();
    expect(host.textContent).toContain("Media Library only");
    expect(host.textContent).not.toMatch(/Test run|Update Creator Toolset/);
    await act(async () => host.querySelector("button")!.click());
    expect(host.querySelector("pre")?.textContent).toBe("node apps/captions/public/helper/setup-linux-worker.mjs editor");
    expect(host.textContent).toContain("Media Library only");
    pc.work = { library: true, v: 1, steps: ["render"] };
    await render();
    expect(host.textContent).toContain("Media Library and Editor");
    expect(host.querySelector("pre")).toBeNull();
    await act(async () => host.querySelector("button")!.click());
    expect(host.querySelector("pre")?.textContent).toBe("node apps/captions/public/helper/setup-linux-worker.mjs library");
  } finally {
    await act(async () => root.unmount());
  }
});

it("recognizes speech and copy work even when the helper can list folders", () => {
  expect(workOf({ report: pc.report, kinds: ["transcribe", "helper-check", "copy", "folder-list"] })).toBe("transcripts");
  expect(workOf({ report: pc.report, kinds: ["helper-check", "copy", "folder-list"] })).toBe("copies");
});
