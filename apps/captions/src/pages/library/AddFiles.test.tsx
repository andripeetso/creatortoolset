// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LibrarySummary } from "@contracts/library";
import { resetImportQueue, useImportQueue } from "@/lib/import-queue";
import { useAddFiles } from "./AddFiles";

const m = vi.hoisted(() => ({
  chooseCopyFolderOnMac: vi.fn(async () => undefined as string | null | undefined),
  macReadFolders: vi.fn(async () => ({ folders: [] as string[], reads: [] as string[], readGiven: true })),
  readWhereTheyAre: vi.fn(async () => [] as string[]),
  unchooseCopyFolder: vi.fn(),
  addImports: vi.fn(),
}));

vi.mock("@/lib/thisMac", async (orig) => ({
  ...(await orig<typeof import("@/lib/thisMac")>()),
  chooseCopyFolderOnMac: m.chooseCopyFolderOnMac,
}));
vi.mock("@/lib/local-files", async (orig) => ({
  ...(await orig<typeof import("@/lib/local-files")>()),
  macReadFolders: m.macReadFolders,
  readWhereTheyAre: m.readWhereTheyAre,
  unchooseCopyFolder: m.unchooseCopyFolder,
}));
vi.mock("@/lib/import-queue", async (orig) => ({
  ...(await orig<typeof import("@/lib/import-queue")>()),
  addImports: m.addImports,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let host: HTMLDivElement | undefined;

const library = {
  id: "lib_1",
  name: "Studio",
  settings: { blurFaces: false, upload: "none", proxy: true },
} as unknown as LibrarySummary;

const buttonByText = (text: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === text);

beforeEach(() => {
  vi.clearAllMocks();
  resetImportQueue();
  document.documentElement.dataset.macImport = "1";
  document.documentElement.dataset.macDevice = "mac_1";
  (window as { webkit?: unknown }).webkit = { messageHandlers: { thisMac: { postMessage: vi.fn() } } };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_u: unknown, init?: RequestInit) =>
      init?.method === "POST"
        ? new Response(JSON.stringify({ ok: true }), { status: 200 })
        : new Response(JSON.stringify({ folders: [] })),
    ),
  );
});

afterEach(() => {
  if (root) act(() => root!.unmount());
  host?.remove();
  root = host = undefined;
  delete document.documentElement.dataset.macImport;
  delete document.documentElement.dataset.macDevice;
  delete (window as { webkit?: unknown }).webkit;
  vi.unstubAllGlobals();
});

async function mountAddFiles(onError = vi.fn()) {
  let api!: ReturnType<typeof useAddFiles>;
  const Host = () => {
    api = useAddFiles({ library, watch: { allowed: false } as never, folder: null, faceBlur: false, onError });
    return api.dialog;
  };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<MemoryRouter><Host /></MemoryRouter>));
  return { getApi: () => api, onError };
}

describe("useAddFiles inline copy folder flow", () => {
  it("picks a folder inline, rejects a pre-existing source folder without wiping its read grant, then registers and queues on Add", async () => {
    const file = new File(["x"], "clip.mov");
    const paths = new Map([[file, "/Volumes/Card/DCIM/clip.mov"]]);
    // Pretend /Volumes/Card already had a Mac read/drop grant
    m.macReadFolders
      .mockResolvedValueOnce({ folders: ["/Volumes/Card"], reads: [], readGiven: true })
      .mockResolvedValueOnce({ folders: ["/Volumes/Card"], reads: [], readGiven: true })
      .mockResolvedValueOnce({ folders: ["/Volumes/Card"], reads: [], readGiven: true });
    m.chooseCopyFolderOnMac
      .mockResolvedValueOnce("/Volumes/Card")
      .mockResolvedValueOnce("/Volumes/SSD/Media");

    const { getApi, onError } = await mountAddFiles();
    const pending = getApi().add([file], paths);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(document.body.textContent).toContain("Files on a camera card go offline when the card is ejected.");
    expect(document.body.textContent).toContain("Choose a Media folder to copy into.");

    // First pick: source folder that already had a read grant -> rejected, unchooseCopyFolder called, macReadFolders(remove) NOT called
    await act(async () => buttonByText("Choose folder")!.click());
    expect(document.body.textContent).toContain("Choose a different folder");
    expect(m.unchooseCopyFolder).toHaveBeenCalledWith("/Volumes/Card");
    expect(m.macReadFolders).not.toHaveBeenCalledWith("/Volumes/Card");

    // Second pick: valid new folder -> shows destination, Add registers and queues copy
    await act(async () => buttonByText("Choose folder")!.click());
    expect(document.body.textContent).toContain("Copied once into Media/Imports.");
    await act(async () => buttonByText("Add")!.click());
    await pending;

    const post = vi.mocked(fetch).mock.calls.find(([, init]) => init?.method === "POST")!;
    expect(JSON.parse(String(post[1]!.body))).toEqual({ role: "footage", host: "mac_1", path: "/Volumes/SSD/Media" });
    expect(m.addImports).toHaveBeenCalledTimes(1);
    expect(m.addImports.mock.calls[0]![1].copies?.get(file)).toMatch(/^\/Volumes\/SSD\/Media\/Imports\/.*\/clip\.mov$/);
    expect(onError).not.toHaveBeenCalled();
  });

  it("cancelling after picking a newly granted folder rolls back its Mac grant and queues nothing", async () => {
    const file = new File(["x"], "clip.mov");
    const paths = new Map([[file, "/Users/tiny/Downloads/clip.mov"]]);
    m.macReadFolders.mockResolvedValue({ folders: [], reads: [], readGiven: true });
    m.chooseCopyFolderOnMac.mockResolvedValueOnce("/Volumes/SSD/Temp");

    const { getApi } = await mountAddFiles();
    const pending = getApi().add([file], paths);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => buttonByText("Choose folder")!.click());
    await act(async () => buttonByText("Cancel")!.click());
    expect(await pending).toEqual([]);
    expect(m.macReadFolders).toHaveBeenCalledWith("/Volumes/SSD/Temp");
    expect(m.unchooseCopyFolder).not.toHaveBeenCalled();
    expect(m.addImports).not.toHaveBeenCalled();
    expect(useImportQueue.getState().items).toEqual([]);
  });

  it("offers Upload to server on a Blur faces library with Blurred uploads, and unticking passes upload: 'no'", async () => {
    const blurLib = {
      id: "lib_blur",
      name: "Studio",
      settings: { blurFaces: true, upload: "originals", proxy: true },
      mayKeepAsFilmed: true,
    } as unknown as LibrarySummary;
    let api!: ReturnType<typeof useAddFiles>;
    const Host = () => {
      api = useAddFiles({ library: blurLib, watch: { allowed: false } as never, folder: null, faceBlur: true, onError: vi.fn() });
      return api.dialog;
    };
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(<MemoryRouter><Host /></MemoryRouter>));

    const file = new File(["x"], "clip.mov");
    const paths = new Map([[file, "/Volumes/SSD/Media/clip.mov"]]);
    m.macReadFolders.mockResolvedValue({ folders: ["/Volumes/SSD/Media"], reads: ["/Volumes/SSD/Media"], readGiven: true });

    const pending = api.add([file], paths);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const uploadCheckbox = document.getElementById("process-upload") as HTMLButtonElement | null;
    expect(uploadCheckbox).not.toBeNull();
    expect(uploadCheckbox!.getAttribute("aria-checked")).toBe("true");
    await act(async () => uploadCheckbox!.click());
    expect(uploadCheckbox!.getAttribute("aria-checked")).toBe("false");
    await act(async () => buttonByText("Add")!.click());
    await pending;

    expect(m.addImports).toHaveBeenCalledTimes(1);
    expect(m.addImports.mock.calls[0]![1]).toMatchObject({ mac: true, blur: true, upload: "no" });
  });

  it("offers Upload to server on a self-hosted Server even when watch.allowed is true", async () => {
    const { useAuth } = await import("@/lib/auth");
    useAuth.setState({ kind: "server" });
    try {
      const serverLib = {
        id: "lib_srv",
        name: "Library",
        settings: { blurFaces: true, upload: "originals", proxy: true },
        mayKeepAsFilmed: true,
      } as unknown as LibrarySummary;
      let api!: ReturnType<typeof useAddFiles>;
      const Host = () => {
        api = useAddFiles({ library: serverLib, watch: { allowed: true } as never, folder: null, faceBlur: true, onError: vi.fn() });
        return api.dialog;
      };
      host = document.createElement("div");
      document.body.append(host);
      root = createRoot(host);
      await act(async () => root!.render(<MemoryRouter><Host /></MemoryRouter>));

      const file = new File(["x"], "clip.mov");
      const paths = new Map([[file, "/Volumes/SSD/Media/clip.mov"]]);
      m.macReadFolders.mockResolvedValue({ folders: ["/Volumes/SSD/Media"], reads: ["/Volumes/SSD/Media"], readGiven: true });

      const pending = api.add([file], paths);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      const uploadCheckbox = document.getElementById("process-upload") as HTMLButtonElement | null;
      expect(uploadCheckbox).not.toBeNull();
      expect(uploadCheckbox!.getAttribute("aria-checked")).toBe("true");
      await act(async () => uploadCheckbox!.click());
      await act(async () => buttonByText("Add")!.click());
      await pending;

      expect(m.addImports).toHaveBeenCalledTimes(1);
      expect(m.addImports.mock.calls[0]![1]).toMatchObject({ mac: true, blur: true, upload: "no" });
    } finally {
      useAuth.setState({ kind: "mac" });
    }
  });
});
