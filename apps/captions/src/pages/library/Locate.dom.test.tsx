// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { Locate } from "./Locate";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const scan = vi.hoisted(() => vi.fn());
vi.mock("@/lib/thisMac", () => ({ macImports: () => true, chooseFolderOnMac: async () => "/New", importLocate: scan }));
vi.mock("@/lib/dialogs", () => ({ confirmDialog: async () => true }));
vi.mock("@/lib/onMac", () => ({ deviceHere: async () => "mac" }));
vi.mock("@/lib/providers", () => ({ thisMacDevice: () => "mac" }));

it("submits a fresh scan with the preview revision when another copy appears before confirmation", async () => {
  const div = document.createElement("div");
  const root = createRoot(div);
  const file = { path: "/New/a.mov", size: 1, quick: "a".repeat(64) };
  const files = [file, { ...file, path: "/New/copy.mov" }];
  scan.mockResolvedValueOnce({ gone: ["a"], files: [file] }).mockResolvedValueOnce({ gone: ["a"], files });
  const request = vi.fn().mockResolvedValueOnce(Response.json({ files: [{ id: "a", path: "/Old/a.mov", bytes: 1 }] }))
    .mockResolvedValueOnce(Response.json({ matches: [{ from: "/Old/a.mov", to: file.path }], revision: "before", ambiguous: 0, unmatched: 0 }))
    .mockResolvedValueOnce(Response.json({ error: "Check the folder again" }, { status: 409 }));
  vi.stubGlobal("fetch", request);
  try {
    act(() => root.render(<Locate libraryId="lib" versionId="a" missing onMac />));
    await act(async () => div.querySelector("button")!.click());
    expect(scan).toHaveBeenCalledTimes(2);
    expect(JSON.parse(request.mock.calls[2]![1].body)).toMatchObject({ revision: "before", files });
    expect(div.textContent).toContain("Check the folder again");
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
