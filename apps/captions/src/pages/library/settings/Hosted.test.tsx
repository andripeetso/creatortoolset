// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { LibrarySummary } from "@contracts/library";
import type { HostingInventory, HostingPreview } from "@contracts/library-hosting";
import { HostedInventory } from "./Hosted";

const { call, writable } = vi.hoisted(() => ({ call: vi.fn(), writable: vi.fn(() => true) }));
vi.mock("@/components/settings/StorageRows", () => ({ call }));
vi.mock("@/lib/auth", () => ({ canChange: writable, useMe: () => ({ role: "admin" }) }));
vi.mock("@/lib/sync", () => ({ onTopic: () => () => {} }));
vi.mock("@/lib/workspace", () => ({
  useWorkspace: (select: (state: unknown) => unknown) => select({ currentProjectId: "tiny", projects: [{ id: "tiny", name: "Tiny Acrobatics" }] }),
}));
vi.mock("@/components/settings/KeptRows", () => ({ bytesLabel: (bytes: number) => String(bytes) }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
afterEach(() => {
  if (root) act(() => root!.unmount());
  root = undefined;
  document.body.innerHTML = "";
  call.mockReset();
  writable.mockReturnValue(true);
});
const inventory: HostingInventory = {
  owner: true, server: "Tiny server", originalsStore: "Server disk", proxiesStore: "S3 bucket",
  originals: { files: 0, bytes: 0, unknown: 1, missing: 0 }, proxies: { files: 1, bytes: 15, unknown: 0, missing: 0 },
  cached: 2, linked: 1, temporary: { files: 1, bytes: 300 }, jobs: { queued: 0, running: 0, stopped: 0, failed: 0 },
};
const preview: HostingPreview = {
  token: "approved", files: 2, originals: 2, originalBytes: 32, proxies: 1, proxyBytes: 8, finals: 1,
  unavailable: 1, exceptions: 2, active: 3, computers: [{ name: "Tiny Mac", files: 2 }],
};
const button = (label: string) => [...document.querySelectorAll("button")].find((node) => node.textContent === label);
const render = async (id = "lib", readOnly = false) => {
  if (!root) root = createRoot(document.body.appendChild(document.createElement("div")));
  const library = { id, readOnly, name: id, settings: { upload: "all" } } as LibrarySummary;
  await act(async () => root!.render(<HostedInventory library={library} />));
};

it("separates checked and unchecked files, previews before uploading and only submits the approved selection", async () => {
  call.mockResolvedValueOnce(inventory).mockResolvedValueOnce(preview).mockResolvedValueOnce({ queued: 2 }).mockResolvedValue(inventory);
  await render();
  expect(document.body.textContent).toContain("1 unchecked");
  expect(document.body.textContent).toContain("1 file · 15 B");
  await act(async () => button("Upload missing files")!.click());
  expect(call.mock.calls.every(([, method]) => method === "GET")).toBe(true);
  expect(document.body.textContent).toContain("Tiny Acrobatics · Tiny server");
  expect(document.body.textContent).toContain("Tiny Mac · 2 files");
  expect(document.body.textContent).toContain("2 with exceptions");
  await act(async () => button("Upload 2 files")!.click());
  expect(call).toHaveBeenCalledWith("/api/library/lib/hosting/start", "POST", { token: "approved" }, "tiny");
  expect(button("Upload 2 files")).toBeUndefined();
});

it.each(["member", "viewOnly"])("shows a %s the inventory without mutations", async (role) => {
  if (role === "viewOnly") writable.mockReturnValue(false);
  call.mockResolvedValue(inventory);
  await render("lib", role === "member");
  expect(document.body.textContent).toContain("Stored proxies");
  expect(button("Check storage")).toBeUndefined();
  expect(button("Upload missing files")).toBeUndefined();
});

it.each([0, 1, 2])("separates verification from temporary retention for %i verified copies", async verified => {
  call.mockResolvedValue({ ...inventory, temporary: { files: 2, bytes: 300, verified } });
  await render();
  const text = document.body.textContent!;
  expect(text.includes("verified on a computer")).toBe(verified > 0);
  expect(text.includes("waiting for verification")).toBe(verified < 2);
});

it("ignores a late preview after switching libraries", async () => {
  let finish!: (p: HostingPreview) => void;
  call.mockResolvedValueOnce(inventory).mockReturnValueOnce(new Promise<HostingPreview>((resolve) => { finish = resolve; })).mockResolvedValue(inventory);
  await render();
  await act(async () => button("Upload missing files")!.click());
  expect(button("Checking…")?.disabled).toBe(true);
  await render("other");
  await act(async () => finish(preview));
  expect(button("Upload 2 files")).toBeUndefined();
});
