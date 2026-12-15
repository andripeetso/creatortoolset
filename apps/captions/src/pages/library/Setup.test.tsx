// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flagsOf, LIBRARY_SETUP_DONE, type LibrarySummary } from "@contracts/library";
import { THIS_COMPUTER, type StorageView } from "@contracts/storage";
import type { LibrarySetupRequest } from "@contracts/library-setup";
import type { PickedFolder } from "@/lib/thisMac";
import { LibrarySetup } from "./Setup";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const h = vi.hoisted(() => ({
  mac: true, writable: true, workspace: "ws_1", kind: "mac", host: "" as string | undefined,
  storage: {} as StorageView,
  pick: vi.fn<() => Promise<PickedFolder | null>>(),
  pair: vi.fn<() => Promise<{ device: string } | undefined>>(),
  drops: vi.fn<() => Promise<{ path: string; folder: boolean }[]>>(),
  estimate: vi.fn<(url: string) => Promise<unknown>>(),
  make: vi.fn<(folder: string, names: string[]) => Promise<{ made: string[]; failed: { name: string; error: string }[]; children?: string[] }>>(),
  save: vi.fn<(request: LibrarySetupRequest, workspace?: string) => Promise<unknown>>(),
  wake: vi.fn(),
}));

vi.mock("@/components/settings/ThisMacSection", () => ({ hasThisMac: () => h.mac }));
vi.mock("@/lib/thisMac", () => ({
  pickFolderOnMac: h.pick, pairThisMac: h.pair, importMake: h.make, droppedOnMac: h.drops,
}));
vi.mock("@/lib/local-files", () => ({ foldersChanged: h.wake }));
vi.mock("@/lib/library", () => ({ getEstimate: async () => ({}) }));
vi.mock("@/lib/providers", () => ({ thisMacDevice: () => h.host }));
vi.mock("@/lib/auth", () => ({
  useAuth: (select: (s: object) => unknown) => select({ kind: h.kind, me: { role: "admin", username: "tiny" } }),
  canChange: () => h.writable,
  useMe: () => ({ username: "tiny" }),
}));
vi.mock("@/lib/workspace", () => ({
  currentProject: () => ({ id: h.workspace, name: "Tiny Acrobatics" }),
  useWorkspace: (select: (s: object) => unknown) => select({}),
}));
vi.mock("@/components/settings/StorageRows", () => ({
  STORAGE_API: "/api/devices/storage",
  call: async (url: string, method: string, body: LibrarySetupRequest, workspace?: string) => {
    if (url === "/api/work/server-work") return { serverName: "Tiny server" };
    if (url === "/api/devices/storage" && method === "GET") return h.storage;
    if (url.startsWith("/api/library/lib_1/estimate?")) return h.estimate(url);
    if (url === "/api/library/lib_1/setup" && method === "POST") return h.save(body, workspace);
    throw new Error("Unexpected call " + url);
  },
}));

const library: LibrarySummary = {
  id: "lib_1", name: "Tiny", storage: "local", mayKeepAsFilmed: true,
  settings: { ...flagsOf("high"), proxy: false, upload: "none", finalsUpload: "all", organize: "ai" },
};
let root: Root;
let host: HTMLDivElement;
const onDone = vi.fn();
const onClose = vi.fn();
const onEvent = vi.fn();

beforeEach(() => {
  vi.resetAllMocks();
  Object.assign(h, {
    mac: true, writable: true, workspace: "ws_1", kind: "mac", host: undefined,
    storage: { revision: "v1", folders: [], serverDisks: [] },
  });
  h.pick.mockResolvedValue(null);
  h.pair.mockResolvedValue({ device: "paired" });
  h.make.mockImplementation(async (path, names) => ({ made: names.map((n) => `${path}/${n}`), failed: [] }));
  h.save.mockImplementation(async (r) => ({ ...library, settings: { ...r.expectedSettings, ...r.settings, setupAt: "2026-01-01" } }));
  h.estimate.mockResolvedValue({ proposal: { needs: [], hourUsd: 1.23 } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  window.addEventListener(LIBRARY_SETUP_DONE, onEvent);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  window.removeEventListener(LIBRARY_SETUP_DONE, onEvent);
  vi.useRealTimers();
});

async function mount(value = library, inline = true) {
  await act(async () => root.render(<MemoryRouter>
    <LibrarySetup library={value} inline={inline} onDone={onDone} onClose={onClose} />
  </MemoryRouter>));
}
const shown = () => document.body.textContent;
const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === label)!;
const press = (label: string) => act(async () => button(label).click());
const click = (label: string) => act(async () => document.querySelector<HTMLElement>(`[aria-label="${label}"]`)!.click());
const writes = () => h.make.mock.calls.filter(([, names]) => names.length);
const rowPaths = () => h.save.mock.calls[0]![0].folders!.rows.map((r) => r.path);

describe("two-screen Media Library setup", () => {
  it("previews recognized names, creates only missing directories and submits one reviewed configuration", async () => {
    await mount(library, false);
    expect(shown()).toContain("~/Movies/Creator Toolset/Tiny Acrobatics");
    h.pick.mockResolvedValue({ path: "/Volumes/Tiny/FOOTAGE", siblings: ["FOOTAGE", "exports"] });
    await press("Change…");
    expect(shown()).toContain("/Volumes/Tiny/FOOTAGE");
    expect(shown()).toContain("/Volumes/Tiny/exports");
    await press("Continue");
    expect(shown()).toContain("/Volumes/Tiny/FOOTAGE");
    expect(shown()).not.toContain("/Volumes/Tiny/FOOTAGE/Imports");
    expect(shown()).toContain("Analysis · High");
    expect(writes()).toEqual([]);
    expect(h.save).not.toHaveBeenCalled();
    await press("Start indexing");
    expect(writes()).toEqual([["/Volumes/Tiny", ["Project files"]]]);
    expect(h.save).toHaveBeenCalledTimes(1);
    expect(h.save.mock.calls[0]).toMatchObject([{
      operationId: expect.any(String), workspace: "ws_1",
      settings: { proxy: false, timeline: true, organize: "ai" },
      folders: { host: THIS_COMPUTER, expectedRevision: "v1", preferredPath: "/Volumes/Tiny/FOOTAGE" },
    }, "ws_1"]);
    expect(rowPaths()).toEqual(["/Volumes/Tiny/FOOTAGE", "/Volumes/Tiny/Project files", "/Volumes/Tiny/exports"]);
    expect(onDone).toHaveBeenCalledOnce();
    expect(onEvent).toHaveBeenCalledOnce();
    expect(h.wake).toHaveBeenCalledOnce();
  });

  it("removing the first source takes its sibling suggestions away with it", async () => {
    h.kind = "server";
    await mount();
    await click("Use existing folders");
    expect(button("Continue").disabled).toBe(true);
    h.pick.mockResolvedValueOnce({ path: "/First/Clips", siblings: ["projects", "EXPORTS"] });
    await press("Add folder…");
    h.pick.mockResolvedValueOnce({ path: "/Second/Clips", siblings: ["PROJECTS", "exports"] });
    await press("Add folder…");
    await click("Remove /First/Clips");
    await press("Continue");
    expect(shown()).toContain("Tiny server");
    expect(shown()).toContain("Uploads Final exports");
    expect(shown()).toContain("/Second/Clips");
    await press("Index only");
    expect(shown()).not.toContain("video with sound");
    await press("Start indexing");
    expect(rowPaths()).toEqual(["/Second/Clips", "/Second/PROJECTS", "/Second/exports"]);
    expect(writes()).toEqual([]);
    expect(h.save.mock.calls[0]![0]).toMatchObject({
      settings: { ...flagsOf("off"), upload: "none", finalsUpload: "all" }, folders: { host: "paired" },
    });
  });

  it("switching modes after Back discards source-specific paths", async () => {
    await mount();
    await click("Use existing folders");
    h.pick.mockResolvedValueOnce({ path: "/First/Clips", siblings: ["projects", "EXPORTS"] });
    await press("Add folder…");
    await press("Continue");
    await press("Back");
    await click("Create a Library folder");
    await press("Continue");
    await press("Start indexing");
    expect(rowPaths()[0]).toBe("~/Movies/Creator Toolset/Tiny Acrobatics/Source media");
    expect(rowPaths().join()).not.toContain("First");
  });

  it("reopens current folders and settings without any setup, folder, or model writes", async () => {
    h.kind = "cloud";
    h.host = "mac";
    h.storage.folders = (["footage", "projects", "library"] as const).map((role) => ({
      id: role, name: role, role, origin: { host: "mac", path: "/Tiny/" + role }, make: false, createdAt: 1, reach: {},
    }));
    await mount({ ...library, settings: { ...library.settings, setupAt: "2026-01-01", proxy: true, timeline: false, upload: "all", finalsUpload: "none", organize: "own" } });
    await press("Continue");
    expect(shown()).toContain("/Tiny/footage");
    expect(shown()).toContain("Uploads proxies, originals");
    expect(document.querySelector<HTMLSelectElement>('[aria-label="Organization"]')?.value).toBe("own");
    await press("Save changes");
    expect(onClose).toHaveBeenCalledOnce();
    expect(h.save).not.toHaveBeenCalled();
    expect(h.make).not.toHaveBeenCalled();
    expect(h.wake).not.toHaveBeenCalled();
  });

  it("keeps the draft after a partial directory failure, then retries a lost reply using its original operation", async () => {
    await mount();
    await press("Continue");
    h.make.mockResolvedValueOnce({ made: ["/Tiny/Source media"], failed: [{ name: "Project files", error: "Disk full" }] });
    await press("Start indexing");
    expect(shown()).toContain("Disk full");
    expect(shown()).toContain("Created /Tiny/Source media");
    expect(h.save).not.toHaveBeenCalled();
    h.save.mockRejectedValueOnce(new Error("Already timed out"));
    await press("Start indexing");
    expect(shown()).toContain("Already timed out");
    expect(onDone).not.toHaveBeenCalled();
    await press("Start indexing");
    expect(writes()).toHaveLength(2);
    expect(h.save.mock.calls[0]).toEqual(h.save.mock.calls[1]);
    expect(onDone).toHaveBeenCalledOnce();
  });

  it("ignores pairing from a previous workspace and lets the new workspace leave without writing", async () => {
    h.kind = "server";
    let complete!: (r: { device: string }) => void;
    h.pair.mockImplementationOnce(() => new Promise((resolve) => { complete = resolve; }));
    await mount();
    await press("Continue");
    await press("Start indexing");
    expect(button("Saving…").disabled).toBe(true);
    h.workspace = "ws_2";
    await mount();
    await act(async () => complete({ device: "old" }));
    expect(writes()).toEqual([]);
    expect(h.save).not.toHaveBeenCalled();
    await press("Finish later");
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("drops late picker replies, accepts multiple dropped sources and lets the user choose a destination", async () => {
    let complete!: (r: PickedFolder) => void;
    h.pick.mockImplementationOnce(() => new Promise((resolve) => { complete = resolve; }));
    await mount();
    await press("Change…");
    h.workspace = "ws_2";
    await mount();
    await act(async () => complete({ path: "/Old/Folders" }));
    expect(shown()).not.toContain("Old");
    await click("Use existing folders");
    h.drops.mockResolvedValue([{ path: "/One/Footage", folder: true }, { path: "/Two/Archive", folder: true }]);
    await act(async () => { host.querySelector("section > div")!.dispatchEvent(new Event("drop", { bubbles: true })); });
    await press("Continue");
    const target = document.querySelector<HTMLSelectElement>('select[aria-label="Save new imports to"]')!;
    await act(async () => { target.value = "/Two/Archive"; target.dispatchEvent(new Event("change", { bubbles: true })); });
    await press("Start indexing");
    expect(h.save.mock.calls[0]![0].folders?.preferredPath).toBe("/Two/Archive");
  });

  it("debounces model estimates, ignores stale results and keeps index only available", async () => {
    vi.useFakeTimers();
    let complete!: (r: unknown) => void;
    h.estimate.mockImplementationOnce(() => new Promise((resolve) => { complete = resolve; }));
    await mount();
    await press("Continue");
    await act(async () => vi.advanceTimersByTimeAsync(210).then(() => {}));
    const select = document.querySelector<HTMLSelectElement>('select[aria-label="Video breakdown"]')!;
    await act(async () => { select.value = "antigravity"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await act(async () => vi.advanceTimersByTimeAsync(210).then(() => {}));
    expect(h.estimate.mock.calls.at(-1)?.[0]).toContain("effort=high&watchModel=antigravity");
    expect(shown()).toContain("$1.23");
    await act(async () => complete({ proposal: { hourUsd: 99, needs: [] } }));
    expect(shown()).not.toContain("$99");
    await press("Index only");
    expect(shown()).toContain("No automatic analysis charges");
  });

  it("has no Mac picker in a plain browser or owner actions for a member", async () => {
    h.mac = false;
    await mount();
    expect(button("Change…")).toBeUndefined();
    await mount({ ...library, readOnly: true });
    expect(button("Continue")).toBeUndefined();
    expect(h.save).not.toHaveBeenCalled();
  });
});
