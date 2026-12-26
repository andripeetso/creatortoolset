import { afterEach, expect, it, vi } from "vitest";
import { setOffline } from "./offline-state";

const { notice, choose } = vi.hoisted(() => ({ notice: vi.fn(), choose: vi.fn() }));
vi.mock("sonner", () => ({ toast: notice }));
vi.mock("@/lib/providers", () => ({ thisMacDevice: () => "this-mac" }));
vi.mock("@/lib/thisMac", () => ({ chooseDownloadLocation: choose }));
afterEach(() => { vi.unstubAllGlobals(); });

it("offers to change the offline folder on a disconnected drive without cancelling the request", async () => {
  const request = vi.fn(async () => Response.json({ versions: ["v"], diskAway: true }));
  vi.stubGlobal("fetch", request);
  await setOffline({ version: "v" }, true);
  expect(request).toHaveBeenCalledWith("/api/library/offline", expect.objectContaining({
    body: JSON.stringify({ version: "v", on: true, device: "this-mac" }),
  }));
  expect(choose).not.toHaveBeenCalled();
  expect(notice.mock.calls[0]![0]).toContain("isn’t connected");
  expect(notice.mock.calls[0]![1].description).toContain("existing downloads stay on the disconnected drive");
  choose.mockResolvedValue({ path: null });
  await notice.mock.calls[0]![1].action.onClick();
  expect(choose).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledOnce();
});
