// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import LibrarySharePage from "../LibrarySharePage";
import { ClipShare } from "./ClipShare";
import { rememberLink } from "./clip";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@/lib/auth", () => ({ useMe: () => ({}), canChange: () => true }));
vi.mock("@/lib/local-cache", () => ({ useCachedLoad: () => ({ data: [{ id: "lib" }] }) }));
vi.mock("@/lib/library", () => ({ listLibraries: vi.fn(), useLibraryChanges: vi.fn() }));

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  localStorage.clear();
});

it("offers the original only after the owner chooses to upload this clip for this link", async () => {
  const row = { id: "link", target: { kind: "asset", id: "clip" }, scope: "download", expiresAt: Date.now() + 86400000 };
  rememberLink(row.id, "/library/s/example");
  const sent: unknown[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url === "/api/library/lib/shares") return Response.json({ shares: [row] });
    if (url !== "/api/library/shares/link/file") throw new Error(url);
    if (init.method === "POST") sent.push(JSON.parse(String(init.body)));
    return Response.json({ versionId: "v", playable: false, downloadable: false, original: sent.length ? "sending" : "onComputer" });
  });
  await act(async () => root.render(<ClipShare libraryId="lib" assetId="clip" versionId="v" title="Clip" open onOpenChange={() => {}} />));
  expect(sent).toEqual([]);
  const button = [...document.querySelectorAll("button")].find((b) => b.textContent === "Upload this original");
  expect(button).toBeDefined();
  await act(async () => button!.click());
  expect(sent).toEqual([{ versionId: "v" }]);
  expect(document.body.textContent).toContain("Upload pending");
});

it("shows a message for unavailable media and keeps the working downloads on a mixed link", async () => {
  vi.stubGlobal("fetch", async () => Response.json({
    scope: "download",
    items: [
      { id: "a", title: "Unavailable", kind: "video" },
      { id: "b", title: "Preview", kind: "video", playUrl: "/preview" },
      { id: "c", title: "Ready", kind: "video", playUrl: "/play", sourceUrl: "/download" },
    ],
  }));
  await act(async () => root.render(
    <MemoryRouter initialEntries={["/library/s/example"]}>
      <Routes><Route path="/library/s/:token" element={<LibrarySharePage />} /></Routes>
    </MemoryRouter>,
  ));
  expect(host.querySelectorAll("video")).toHaveLength(2);
  expect(host.querySelectorAll("a[download]")).toHaveLength(1);
  expect(host.querySelector("a[download]")?.getAttribute("href")).toBe("/download");
  expect(host.textContent).toContain("Ask the sender");
  expect(host.textContent).toContain("You can preview");
});
