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
  placesState: vi.fn(),
  importMake: vi.fn(),
  macReadFolders: vi.fn(async () => ({ folders: [] as string[], reads: [] as string[], readGiven: true })),
  readWhereTheyAre: vi.fn(async () => [] as string[]),
  unchooseCopyFolder: vi.fn(),
  addImports: vi.fn(),
}));

vi.mock("@/lib/thisMac", async (orig) => ({
  ...(await orig<typeof import("@/lib/thisMac")>()),
  chooseCopyFolderOnMac: m.chooseCopyFolderOnMac,
  importMake: m.importMake,
}));
vi.mock("@/lib/local-files", async (orig) => ({
  ...(await orig<typeof import("@/lib/local-files")>()),
  macReadFolders: m.macReadFolders,
  readWhereTheyAre: m.readWhereTheyAre,
  unchooseCopyFolder: m.unchooseCopyFolder,
  placesState: m.placesState,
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
  delete document.documentElement.dataset.macLibraryCopy;
  delete (window as { webkit?: unknown }).webkit;
  vi.unstubAllGlobals();
});

async function mountAddFiles(onError = vi.fn(), folderNames?: string[]) {
  let api!: ReturnType<typeof useAddFiles>;
  const Host = () => {
    api = useAddFiles({ library, watch: { allowed: false } as never, folder: folderNames ? "col_open" : null, folderNames, faceBlur: false, onError });
    return api.dialog;
  };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<MemoryRouter><Host /></MemoryRouter>));
  return { getApi: () => api, onError };
}

describe("useAddFiles inline copy folder flow", () => {
  it("reads the saved source before asking when the Mac id arrives with the first drop", async () => {
    delete document.documentElement.dataset.macDevice;
    document.documentElement.dataset.macLibraryCopy = "1";
    (window as { webkit?: unknown }).webkit = { messageHandlers: { thisMac: {
      postMessage: vi.fn(async () => ({ pairs: true, paired: true, device: "mac_1" })),
    } } };
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({
      importWorkspace: "tiny",
      folders: [{ role: "footage", origin: { host: "mac_1", path: "/Volumes/SSD/Media" } }],
    }));
    const file = new File(["x"], "clip.mov");
    const { getApi } = await mountAddFiles(vi.fn(), ["A-roll"]);
    await act(async () => { void getApi().add([file], new Map([[file, "/Volumes/Card/DCIM/clip.mov"]])); });
    expect(document.body.textContent).toContain("/Volumes/SSD/Media/A-roll");
    expect(buttonByText("Choose folder")).toBeUndefined();
    await act(async () => buttonByText("Cancel")!.click());
    expect(m.addImports).not.toHaveBeenCalled();
  });

  it("keeps the preferred drive after a stale scan and copies into the open roll and folder", async () => {
    document.documentElement.dataset.macLibraryCopy = "1";
    const file = new File(["x"], "clip.mov");
    const dest = "/Volumes/SSD/Media/A-roll/Summer Day";
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({
      importWorkspace: "tiny",
      importFolders: [{ workspace: "tiny", host: "mac_1", folderId: "saved" }],
      folders: [
        { id: "first", role: "footage", origin: { host: "mac_1", path: "/Volumes/Another" } },
        { id: "saved", role: "footage", origin: { host: "mac_1", path: "/Volumes/SSD/Media" }, folderState: "disk_away" },
      ],
    }));
    const { getApi } = await mountAddFiles(vi.fn(), ["A-roll", "Summer/Day"]);
    await act(async () => { void getApi().add([file], new Map([[file, "/Volumes/Card/DCIM/clip.mov"]])); });
    expect(document.body.textContent).toContain(dest);
    expect(buttonByText("Choose folder")).toBeUndefined();
    await act(async () => buttonByText("Add")!.click());
    expect(m.addImports).toHaveBeenCalledWith([file], expect.objectContaining({
      folderId: "col_open", workspace: "tiny", copies: new Map([[file, dest + "/clip.mov"]]),
    }));
    expect(m.importMake).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("uses Imports/ for named folders on earlier Mac apps so existing folders never fail write checks", async () => {
    const file = new File(["x"], "clip.mov");
    const path = "/Volumes/SSD/Media";
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({
      importWorkspace: "tiny",
      folders: [{ role: "footage", origin: { host: "mac_1", path } }],
    }));
    const { getApi } = await mountAddFiles(vi.fn(), ["B-roll", "Summer"]);
    await act(async () => { void getApi().add([file], new Map([[file, "/Volumes/Card/DCIM/clip.mov"]])); });
    expect(document.body.textContent).toContain(path + "/Imports/B-roll/Summer");
    await act(async () => buttonByText("Add")!.click());
    expect(m.importMake).not.toHaveBeenCalled();
    expect(m.addImports.mock.calls[0]![1].copies.get(file)).toBe(path + "/Imports/B-roll/Summer/clip.mov");
  });

  it("refuses to copy into a folder excluded by Source media leaveOut settings", async () => {
    document.documentElement.dataset.macLibraryCopy = "1";
    const file = new File(["x"], "clip.mov");
    const path = "/Volumes/SSD/Media";
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({
      importWorkspace: "tiny",
      folders: [{ role: "footage", origin: { host: "mac_1", path }, leaveOut: ["Private"] }],
    }));
    const { getApi, onError } = await mountAddFiles(vi.fn(), ["A-roll", "Private"]);
    await act(async () => { void getApi().add([file], new Map([[file, "/Volumes/Card/DCIM/clip.mov"]])); });
    await act(async () => buttonByText("Add")!.click());
    expect(onError).toHaveBeenCalledWith(expect.stringContaining("excluded by your Source media settings"));
    expect(m.addImports).not.toHaveBeenCalled();
  });

  it("refreshes the saved destination for a waiting drop after the first overlapping drop saves a folder", async () => {
    document.documentElement.dataset.macLibraryCopy = "1";
    const one = new File(["x"], "one.mov");
    const two = new File(["y"], "two.mov");
    let saved = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_u: unknown, init?: RequestInit) => {
        if (init?.method === "POST") {
          saved = true;
          return Response.json({ ok: true });
        }
        return Response.json({
          importWorkspace: "tiny",
          folders: saved ? [{ id: "f1", role: "footage", origin: { host: "mac_1", path: "/Volumes/SSD/Media" } }] : [],
        });
      }),
    );
    m.chooseCopyFolderOnMac.mockResolvedValueOnce("/Volumes/SSD/Media");
    const { getApi } = await mountAddFiles(vi.fn(), ["A-roll"]);
    let both!: Promise<number[][]>;
    await act(async () => {
      both = Promise.all([
        getApi().add([one], new Map([[one, "/Volumes/Card/DCIM/one.mov"]])),
        getApi().add([two], new Map([[two, "/Volumes/Card/DCIM/two.mov"]])),
      ]);
    });
    expect(buttonByText("Choose folder")).toBeDefined();
    await act(async () => buttonByText("Choose folder")!.click());
    await act(async () => buttonByText("Add")!.click());
    // Second dialog now opens with the newly saved /Volumes/SSD/Media and no Choose folder button
    expect(document.body.textContent).toContain("/Volumes/SSD/Media/A-roll");
    expect(buttonByText("Choose folder")).toBeUndefined();
    await act(async () => buttonByText("Add")!.click());
    await both;
    expect(m.addImports).toHaveBeenCalledTimes(2);
    expect(m.addImports.mock.calls[1]![1].copies.get(two)).toBe("/Volumes/SSD/Media/A-roll/two.mov");
  });

  it("keeps the sheet open for an Exports pick and saves a valid replacement as the new preference", async () => {
    document.documentElement.dataset.macLibraryCopy = "1";
    const file = new File(["x"], "clip.mov");
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({
      revision: "v1", importWorkspace: "tiny",
      folders: [{ role: "library", origin: { host: "mac_1", path: "/Volumes/SSD/Exports" } }],
    }));
    m.chooseCopyFolderOnMac.mockResolvedValueOnce("/Volumes/SSD/Exports/Summer").mockResolvedValueOnce("/Volumes/SSD/Media");
    const { getApi } = await mountAddFiles(vi.fn(), ["A-roll", "Summer"]);
    await act(async () => { void getApi().add([file], new Map([[file, "/Volumes/Card/DCIM/clip.mov"]])); });
    await act(async () => buttonByText("Choose folder")!.click());
    expect(document.body.textContent).toContain("outside /Volumes/SSD/Exports");
    expect(m.macReadFolders).toHaveBeenCalledWith("/Volumes/SSD/Exports/Summer");
    expect(fetch).toHaveBeenCalledTimes(1);
    await act(async () => buttonByText("Choose folder")!.click());
    expect(document.body.textContent).toContain("/Volumes/SSD/Media/A-roll/Summer");
    await act(async () => buttonByText("Add")!.click());
    const [url, init] = vi.mocked(fetch).mock.calls[1]!;
    expect(url).toBe("/api/devices/storage/plan");
    expect(JSON.parse(String(init!.body))).toMatchObject({ expectedRevision: "v1", preferredPath: "/Volumes/SSD/Media" });
    expect(m.addImports.mock.calls[0]![1].copies.get(file)).toBe("/Volumes/SSD/Media/A-roll/Summer/clip.mov");
  });

  it("keeps both video prompts when two drops finish checking together", async () => {
    const { getApi } = await mountAddFiles();
    const one = new File(["x"], "one.mov");
    const two = new File(["y"], "two.mov");
    m.addImports.mockReturnValueOnce([17]);
    let batch!: Promise<number[][]>;
    await act(async () => {
      batch = Promise.all([getApi().add([one]), getApi().add([two])]);
    });
    await act(async () => buttonByText("Cancel")!.click());
    await act(async () => buttonByText("Add")!.click());
    expect(await batch).toEqual([[], [17]]);
    expect(m.addImports).toHaveBeenCalledWith([two], expect.anything());
    expect(getApi().checking).toBe(0);
    expect(document.body.style.pointerEvents).not.toBe("none");
  });

  it("resolves every pending batch when leaving the page", async () => {
    const { getApi } = await mountAddFiles();
    let batch!: Promise<number[][]>;
    await act(async () => {
      batch = Promise.all(["one.mov", "two.mov"].map((name) => getApi().add([new File(["x"], name)])));
    });
    await act(async () => root!.unmount());
    root = undefined;
    expect(await batch).toEqual([[], []]);
    expect(m.addImports).not.toHaveBeenCalled();
  });

  it("uses the current Mac selection once for a remote library with Upload off", async () => {
    const files = [new File(["x"], "one.jpg"), new File(["y"], "two.mov")];
    const postMessage = vi.fn(async (ask: string) => ({
      files: ask === "picked" ? files.map(({ name, size }) => ({ name, size, path: "/media/" + name })) : [],
    }));
    (window as { webkit?: unknown }).webkit = { messageHandlers: { thisMac: { postMessage } } };
    m.macReadFolders.mockResolvedValueOnce({ folders: [], reads: ["/media"], readGiven: true });
    const { getApi } = await mountAddFiles();
    await act(async () => { void getApi().add(files); });
    await act(async () => buttonByText("Add")!.click());
    expect(postMessage.mock.calls.filter(([ask]) => ask === "picked")).toHaveLength(1);
    expect(m.addImports).toHaveBeenCalledWith(files, expect.objectContaining({
      mac: true, paths: new Map(files.map((f) => [f, "/media/" + f.name])),
    }));
  });

  it("never uses the last picker selection for a drop without a path", async () => {
    const postMessage = vi.fn(async () => ({ files: [{ name: "one.jpg", size: 1, path: "/earlier/one.jpg" }] }));
    (window as { webkit?: unknown }).webkit = { messageHandlers: { thisMac: { postMessage } } };
    const { getApi } = await mountAddFiles();
    const files = [new File(["x"], "one.jpg")];
    await act(async () => { await getApi().add(files, new Map()); });
    expect(postMessage).not.toHaveBeenCalled();
    expect(m.addImports).toHaveBeenCalledWith(files, expect.objectContaining({ paths: undefined }));
  });

  it("reports a slow folder check and restores Add files after a failed read", async () => {
    const { getApi, onError } = await mountAddFiles();
    const files = [new File(["x"], "one.jpg"), new File(["x"], "two.mov")];
    let fail!: () => void;
    vi.mocked(fetch).mockImplementationOnce(() => new Promise((resolve) => {
      fail = () => resolve(new Response("{}", { status: 503 }));
    }));
    let pending!: Promise<number[]>;
    await act(async () => {
      pending = getApi().add(files, new Map(files.map((f) => [f, `/media/${f.name}`])));
    });
    expect(getApi().checking).toBe(2);
    await act(async () => {
      fail();
      expect(await pending).toEqual([]);
    });
    expect(onError).toHaveBeenCalledWith(expect.stringContaining("Could not read"));
    expect(getApi().checking).toBe(0);
    expect(m.addImports).not.toHaveBeenCalled();
  });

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
    expect(document.body.textContent).toContain("Choose where this workspace keeps its source media.");

    // First pick: source folder that already had a read grant -> rejected, unchooseCopyFolder called, macReadFolders(remove) NOT called
    await act(async () => buttonByText("Choose folder")!.click());
    expect(document.body.textContent).toContain("Choose a different folder");
    expect(m.unchooseCopyFolder).toHaveBeenCalledWith("/Volumes/Card");
    expect(m.macReadFolders).not.toHaveBeenCalledWith("/Volumes/Card");

    // Second pick: valid new folder -> shows destination, Add registers and queues copy
    await act(async () => buttonByText("Choose folder")!.click());
    expect(document.body.textContent).toContain("/Volumes/SSD/Media/Imports/");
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
});
