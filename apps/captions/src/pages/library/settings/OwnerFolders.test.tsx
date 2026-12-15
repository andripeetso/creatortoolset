// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LibrarySummary } from "@contracts/library";
import type { StorageFolder } from "@contracts/storage";

const m = vi.hoisted(() => ({
  folders: [] as StorageFolder[],
  calls: [] as { path: string; method: string; body?: unknown }[],
  pick: null as { path: string; children?: string[]; siblings?: string[] } | null,
  made: [] as { base: string; names: string[] }[],
  poked: 0,
  errors: [] as string[],
}));

vi.mock("@/lib/dialogs", () => ({ confirmDialog: vi.fn(async () => true) }));
vi.mock("@/lib/local-files", async (orig) => ({
  ...(await orig<typeof import("@/lib/local-files")>()),
  foldersChanged: () => {
    m.poked += 1;
  },
}));
vi.mock("@/lib/providers", () => ({
  useProviders: () => ({ data: { devices: [{ id: "dev_mac", name: "Studio Mac" }] }, refresh: vi.fn(async () => {}) }),
  thisMacDevice: () => "dev_mac",
}));
vi.mock("@/lib/local-cache", () => ({
  useCachedLoad: (key: string) => ({
    data: key.includes("/watch") ? { allowed: true, folders: [], missing: 0 } : { folders: m.folders, revision: "before", here: ["dev_mac"], serverDisks: [] },
    error: null,
    refresh: vi.fn(async () => {}),
  }),
}));
vi.mock("@/lib/library", () => ({
  getEstimate: vi.fn(async () => ({ steps: [] })),
  getWatch: vi.fn(async () => ({ allowed: true, folders: [], missing: 0 })),
  updateLibrary: vi.fn(async (_id: string, patch: { settings: Record<string, unknown> }) => ({ id: "lib_1", settings: patch.settings })),
  useLibraryChanges: vi.fn(),
}));
vi.mock("@/lib/thisMac", async (orig) => ({
  ...(await orig<typeof import("@/lib/thisMac")>()),
  pickFolderOnMac: vi.fn(async () => m.pick),
  importMake: vi.fn(async (base: string, names: string[]) => {
    m.made.push({ base, names });
    return { made: names, failed: [] };
  }),
  macImports: () => true,
  chooseFolderOnMac: vi.fn(async () => null),
  thisMacState: vi.fn(async () => null),
  pairThisMac: vi.fn(async () => null),
}));
vi.mock("@/components/settings/StorageRows", async (orig) => {
  const actual = await orig<typeof import("@/components/settings/StorageRows")>();
  return {
    ...actual,
    call: vi.fn(async (path: string, method = "GET", body?: unknown) => {
      m.calls.push({ path, method, body });
      return { folders: m.folders };
    }),
    removeStorageFolder: vi.fn(async () => ({})),
  };
});

import { OwnerFolders } from "./OwnerFolders";

const lib: LibrarySummary = {
  id: "lib_1",
  name: "Moo Classic",
  settings: { defaultFolders: true },
  counts: { total: 0, ready: 0, processing: 0, missing: 0 },
} as unknown as LibrarySummary;

const folder = (id: string, role: StorageFolder["role"], path: string, extra: Partial<StorageFolder> = {}): StorageFolder => ({
  id,
  role,
  name: path.split("/").pop() ?? path,
  origin: { host: "dev_mac", path },
  make: false,
  createdAt: 1,
  reach: {},
  workspace: "ws_moo",
  ...extra,
});

describe("OwnerFolders", () => {
  let host: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    m.folders = [];
    m.calls = [];
    m.pick = null;
    m.made = [];
    m.poked = 0;
    m.errors = [];
    host = document.createElement("div");
    document.body.appendChild(host);
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    host.remove();
  });

  const render = (workspace = "ws_moo") => {
    act(() => {
      if (!root) root = createRoot(host);
      root.render(<OwnerFolders library={lib} workspace={workspace} onChange={() => {}} onError={(line) => m.errors.push(line)} />);
    });
  };

  it("shows the real Library folder path even when another Source media or another computer's Project files sits first, and hides duplicate folded buttons", () => {
    m.folders = [
      folder("f_extra", "footage", "/Volumes/NAS/EXTRA"),
      folder("f_other_proj", "projects", "/Volumes/OTHER/Projects", { origin: { host: "dev_other", path: "/Volumes/OTHER/Projects" } }),
      folder("f_src", "footage", "/Volumes/NAS/MOO/CREATOR TOOLSET/Source media", { folderState: "ok" }),
      folder("f_proj", "projects", "/Volumes/NAS/MOO/CREATOR TOOLSET/Project files", { folderState: "ok" }),
      folder("f_exp", "library", "/Volumes/NAS/MOO/CREATOR TOOLSET/Final exports", { folderState: "ok" }),
    ];
    render();
    expect(host.textContent).toContain("CREATOR TOOLSET");
    expect(host.textContent).not.toContain("Not set");
    // folded summary does not show redundant inline Change…/Add folder… buttons beside the single Library folder Change…
    const visibleButtons = [...host.querySelectorAll("button")].filter((b) => !b.closest("[inert]")).map((b) => b.textContent?.trim()).filter(Boolean);
    expect(visibleButtons).toContain("Change…");
    expect(visibleButtons).not.toContain("Add folder…");
    expect(host.textContent).toContain("/Volumes/NAS/EXTRA");
    expect(host.textContent).not.toContain("/Volumes/NAS/EXTRA/Imports");
  });

  it("keeps reconnect separate, previews the parent and selects its source in one save before waking the reader", async () => {
    m.folders = [
      folder("f_dead", "footage", "/Volumes/NAS/MOO/FOOTAGE", { folderState: "not_found" }),
      folder("f_proj", "projects", "/Volumes/NAS/MOO/PROJECTS", { folderState: "not_found" }),
    ];
    m.pick = {
      path: "/Volumes/NAS/MOO/CREATOR TOOLSET/Source media",
      children: ["Imports"],
      siblings: ["Source media", "Project files", "Final exports"],
    };
    render();
    // A missing folder automatically unrolls so Reconnect is visible without clicking ⋯.
    const repoint = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Reconnect…" && !b.closest("[inert]"));
    expect(repoint).toBeDefined();
    // clicking Change… on Library folder and picking Source media snaps up to CREATOR TOOLSET without changing the identity of f_dead
    const change = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Change…")!;
    await act(async () => {
      change.click();
    });
    expect(m.made).toEqual([{ base: "/Volumes/NAS/MOO/CREATOR TOOLSET", names: [] }]);
    expect(m.calls).toEqual([expect.objectContaining({
      path: "/api/library/lib_1/setup",
      method: "POST",
      body: expect.objectContaining({
        workspace: "ws_moo", expectedSettings: lib.settings, settings: { defaultFolders: true },
        folders: {
          host: "dev_mac", expectedRevision: "before", preferredPath: "/Volumes/NAS/MOO/CREATOR TOOLSET/Source media",
          rows: [
            { role: "footage", path: "/Volumes/NAS/MOO/CREATOR TOOLSET/Source media" },
            { role: "projects", path: "/Volumes/NAS/MOO/CREATOR TOOLSET/Project files" },
            { role: "library", path: "/Volumes/NAS/MOO/CREATOR TOOLSET/Final exports" },
          ],
        },
      }),
    })]);
    expect(m.poked).toBe(1);
  });

  it("assigns the same source to another workspace deliberately and resets fold state on workspace switch", async () => {
    m.folders = [
      folder("f_other_ws", "footage", "/Volumes/NAS/SHARED/Source media", { workspace: "ws_other", folderState: "ok" }),
      folder("f_dead", "footage", "/Volumes/NAS/MOO/FOOTAGE", { workspace: "ws_moo", folderState: "not_found" }),
      folder("f_ws2_dead", "footage", "/Volumes/NAS/TWO/FOOTAGE", { workspace: "ws_two", folderState: "not_found" }),
    ];
    m.pick = {
      path: "/Volumes/NAS/SHARED",
      children: ["Source media", "Project files", "Final exports"],
    };
    render("ws_moo");
    // user manually folds ws_moo, then switches to ws_two -> ws_two should auto-unroll its broken folder
    const toggle = host.querySelector<HTMLButtonElement>('button[aria-label="Choose each folder"]')!;
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    await act(async () => {
      toggle.click();
    });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    render("ws_two");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    // back to ws_moo: picking SHARED must not call /re-point (server would 400 because ws_other owns that path)
    render("ws_moo");
    const change = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Change…")!;
    await act(async () => {
      change.click();
    });
    expect(m.calls.some((c) => c.path.includes("/re-point"))).toBe(false);
    expect(m.calls[0]?.body).toMatchObject({
      workspace: "ws_moo", folders: { host: "dev_mac", preferredPath: "/Volumes/NAS/SHARED/Source media" },
    });
  });

  it("does not register any paths when a successful Mac response reports a failed subfolder", async () => {
    m.folders = [
      folder("old-source", "footage", "/Volumes/Old/Source media", { folderState: "ok" }),
      folder("old-projects", "projects", "/Volumes/Old/Project files"),
      folder("old-exports", "library", "/Volumes/Old/Final exports"),
    ];
    m.pick = { path: "/Volumes/New", children: [] };
    const { importMake } = await import("@/lib/thisMac");
    vi.mocked(importMake).mockResolvedValueOnce({ made: ["Project files"], failed: [{ name: "Source media", error: "Read-only disk" }], children: [] });
    render();
    const change = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Change…")!;
    await act(async () => change.click());
    expect(m.calls).toEqual([]);
    expect(m.poked).toBe(0);
    expect(m.errors[0]).toContain("Read-only disk");
    expect(m.errors[0]).toContain("Project files");
  });

  it("ignores a picker from the previous workspace before making directories", async () => {
    const { pickFolderOnMac } = await import("@/lib/thisMac");
    let finish!: (p: { path: string; children: string[] }) => void;
    vi.mocked(pickFolderOnMac).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    render();
    const change = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Change…")!;
    await act(async () => change.click());
    render("ws_two");
    await act(async () => finish({ path: "/Volumes/New", children: [] }));
    expect(m.made).toEqual([]);
    expect(m.calls).toEqual([]);
  });
});
