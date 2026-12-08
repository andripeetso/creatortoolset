// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LibrarySummary } from "@contracts/library";
import type { PlacesReport } from "@contracts/places";
import { EmptyDrop } from "./EmptyDrop";
import { CantRead, chatAddInPlace, chatWhereTheyAre, copyAvailable, copyInto, ImportCancelledError, importPlace, isCameraCardPath, lookedLine, keepWhereTheyAre, lookForNew, pickCopyFolder, releaseCopyFolder, SAME_FOLDER_ERROR, sourceRowsHere, useImportQuestion, useWaitingFolders, waitingFolders } from "./Import";

const m = vi.hoisted(() => ({ importScan: vi.fn(), importPrint: vi.fn(), importCopy: vi.fn(), pathOnMac: vi.fn(), checkUpload: vi.fn(), versionPlaces: vi.fn(), reportPlaces: vi.fn(), indexOnMac: vi.fn(), addFromMac: vi.fn(), listMediaFolders: vi.fn(), folderGrant: vi.fn(), macReadFolders: vi.fn(async () => null as { folders: string[]; reads: string[]; readGiven?: boolean } | null), readWhereTheyAre: vi.fn(), unchooseCopyFolder: vi.fn(), chooseDialog: vi.fn(), chooseCopyFolderOnMac: vi.fn(async () => undefined as string | null | undefined), pairThisMac: vi.fn(async () => null as { aiOn: boolean; paired: boolean; device?: string | null } | null), listLibraries: vi.fn(), getWatch: vi.fn(), devices: [{ id: "mac_1", name: "Studio Mac" }] }));
vi.mock("@/lib/thisMac", async (orig) => ({ ...(await orig<typeof import("@/lib/thisMac")>()), importScan: m.importScan, importPrint: m.importPrint, importCopy: m.importCopy, pathOnMac: m.pathOnMac, chooseCopyFolderOnMac: m.chooseCopyFolderOnMac, pairThisMac: m.pairThisMac }));
vi.mock("@/lib/library", async (orig) => ({ ...(await orig<typeof import("@/lib/library")>()), checkUpload: m.checkUpload, versionPlaces: m.versionPlaces, reportPlaces: m.reportPlaces, listLibraries: m.listLibraries, getWatch: m.getWatch }));
vi.mock("@/lib/local-files", async (orig) => ({ ...(await orig<typeof import("@/lib/local-files")>()), listMediaFolders: m.listMediaFolders, folderGrant: m.folderGrant, macReadFolders: m.macReadFolders, readWhereTheyAre: m.readWhereTheyAre, unchooseCopyFolder: m.unchooseCopyFolder }));
vi.mock("@/lib/dialogs", () => ({ chooseDialog: m.chooseDialog }));
vi.mock("@/lib/providers", async (orig) => ({ ...(await orig<typeof import("@/lib/providers")>()), useProviders: () => ({ data: { devices: m.devices } }) }));
vi.mock("@/lib/onMac", async (orig) => ({ ...(await orig<typeof import("@/lib/onMac")>()), indexOnMac: m.indexOnMac, addFromMac: m.addFromMac }));

// Adding files asks nothing: the stored answer decides. Copies go under the first Source media row on this computer.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let host: HTMLDivElement | undefined;
afterEach(() => {
  if (root) act(() => root!.unmount());
  host?.remove();
  root = host = undefined;
  delete document.documentElement.dataset.macImport;
  delete document.documentElement.dataset.macDevice;
  delete (window as { webkit?: unknown }).webkit;
  vi.unstubAllGlobals();
});

/** This computer's Source media rows, as the storage list has them (another computer's row is left out). */
function storage(rows: { path: string; host?: string; role?: string; workspace?: string; leaveOut?: string[]; reach?: Record<string, { path: string; at: number }>; folderState?: string }[]) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify({ folders: rows.map((r) => ({ id: r.path, role: r.role ?? "footage", workspace: r.workspace, origin: { host: r.host ?? "mac_1", path: r.path }, reach: r.reach ?? {}, ...(r.leaveOut ? { leaveOut: r.leaveOut } : {}), ...(r.folderState ? { folderState: r.folderState } : {}) })) }))),
  );
}

describe("where copies go", () => {
  it("the workspace's own Media folder comes before one every workspace uses, whatever the list order", async () => {
    document.documentElement.dataset.macDevice = "mac_1";
    storage([{ path: "/Volumes/Shared/Footage", workspace: "*" }, { path: "/Volumes/Tiny/Footage", workspace: "ws_tiny" }]);
    expect(await sourceRowsHere()).toEqual(["/Volumes/Tiny/Footage", "/Volumes/Shared/Footage"]);
  });

  it("a copy keeps the dropped folder's name under the first Source media row, and a loose file goes in by its own name", () => {
    const inFolder = new File(["x"], "a.mp4");
    Object.defineProperty(inFolder, "webkitRelativePath", { value: "Trip/Day 1/a.mp4" });
    expect(copyInto("~/Movies/Creator Toolset/Tiny/Source media/", inFolder)).toBe("~/Movies/Creator Toolset/Tiny/Source media/Trip/Day 1/a.mp4");
    expect(copyInto("/Volumes/Tiny/Footage", new File(["x"], "b.mp4"))).toBe("/Volumes/Tiny/Footage/b.mp4");
  });

  it("the Source media rows here are the footage rows of this computer, in list order", async () => {
    document.documentElement.dataset.macDevice = "mac_1";
    storage([{ path: "/Volumes/Tiny/Footage" }, { path: "/Volumes/Other/Footage", host: "pc_2" }, { path: "/Volumes/Tiny/Exports", role: "library" }, { path: "/Volumes/Tiny/Footage 2" }]);
    expect(await sourceRowsHere()).toEqual(["/Volumes/Tiny/Footage", "/Volumes/Tiny/Footage 2"]);
  });

  it("no Source media row here means no rows, not a guess", async () => {
    vi.clearAllMocks();
    storage([{ path: "/Volumes/Other/Footage", host: "pc_2" }]);
    expect(await sourceRowsHere()).toEqual([]); // no device id: nothing is read
  });
});

describe("copying", () => {
  it("copying needs the latest Mac app, except a folder the server on this computer copies", () => {
    vi.stubGlobal("webkit", { messageHandlers: { thisMac: { postMessage: async () => ({}) } } });
    expect(copyAvailable("mac")).toBe(false);
    expect(copyAvailable("here", true)).toBe(true);
    document.documentElement.dataset.macImport = "1";
    expect(copyAvailable("mac")).toBe(true);
    expect(copyAvailable("browser")).toBe(false);
  });
});

describe("Look for new files", () => {
  it("adds what is new and reconnects a file the library has at a path this computer doesn't read it from", async () => {
    document.documentElement.dataset.macDevice = "mac_1";
    storage([{ path: "/Volumes/Tiny/Footage" }]);
    const at = (n: string) => `/Volumes/Tiny/Footage/${n}`;
    const scanned = ["new.mov", "moved.mov", "same.mov", "b/copy.mov", "a/copy.mov"];
    m.importScan.mockResolvedValue(scanned.map((n, i) => ({ path: at(n), size: i + 1, mtime: 0 })));
    m.importPrint.mockImplementation(async (paths: string[]) => Object.fromEntries(paths.map((p) => [p, `q-${p.split("/").pop()}`])));
    const known: Record<string, string> = { "q-moved.mov": "v_moved", "q-same.mov": "v_same", "q-copy.mov": "v_copy" };
    m.checkUpload.mockImplementation(async (_lib: string, _size: number, _sha: string, quick: string) =>
      known[quick] ? { duplicateOf: `a_${known[quick]}`, versionId: known[quick] } : {},
    );
    const tried = (tries: string[]) => ({ tries, bytes: 1, quick: null, proxy: null });
    m.versionPlaces.mockResolvedValue({
      versions: {
        // moved since: this computer still has the old path
        v_moved: tried(["/Volumes/Tiny/Old/moved.mov"]),
        // read here already
        v_same: tried([at("same.mov")]),
        // read here at a/copy.mov, seen in this look too: b/copy.mov is a second copy
        v_copy: tried([at("a/copy.mov")]),
      },
    });
    m.reportPlaces.mockImplementation(async (_lib: string, r: PlacesReport) => ({ confirmed: r.confirmed.map((c) => c.versionId), refused: [] }));
    m.indexOnMac.mockResolvedValue({ assetId: "a_new" });
    const library = { id: "lib", name: "Tiny Acrobatics", settings: {} } as unknown as LibrarySummary;
    expect(await lookForNew(library, () => undefined)).toEqual({ added: 1, reconnected: 1, refused: [] });
    expect(m.reportPlaces).toHaveBeenCalledTimes(1);
    expect(m.reportPlaces).toHaveBeenCalledWith("lib", { device: "mac_1", confirmed: [{ versionId: "v_moved", path: at("moved.mov"), quick: "q-moved.mov" }], gone: [] });
  });

  it("reads a folder it may not read through its granted folders inside, reconnects an upload found there, and names the folder", async () => {
    document.documentElement.dataset.macDevice = "mac_1";
    storage([{ path: "/Volumes/Tiny/Footage" }]);
    vi.clearAllMocks();
    const inside = "/Volumes/Tiny/Footage/Day 1";
    m.importScan.mockImplementation(async (p: string) => {
      if (p !== inside) throw new Error("This app may not read that folder. Drop it on the window first.");
      return [{ path: `${inside}/flip.mov`, size: 5, mtime: 0 }];
    });
    m.listMediaFolders.mockResolvedValue([inside, "/Volumes/Tiny/Other"]);
    m.importPrint.mockResolvedValue({ [`${inside}/flip.mov`]: "q-flip" });
    m.checkUpload.mockResolvedValue({ duplicateOf: "a_flip", versionId: "v_flip" });
    // uploaded: the server has no path for it anywhere
    m.versionPlaces.mockResolvedValue({ versions: { v_flip: { tries: [], bytes: 5, quick: "q-flip", proxy: null } } });
    m.reportPlaces.mockImplementation(async (_lib: string, r: PlacesReport) => ({ confirmed: r.confirmed.map((c) => c.versionId), refused: [] }));
    const library = { id: "lib", name: "Tiny Acrobatics", settings: {} } as unknown as LibrarySummary;
    expect(await lookForNew(library, () => undefined)).toEqual({ added: 0, reconnected: 1, refused: ["/Volumes/Tiny/Footage"] });
    expect(m.importScan).toHaveBeenCalledTimes(2); // the folder, then only the granted folder inside it
    expect(m.reportPlaces).toHaveBeenCalledWith("lib", { device: "mac_1", confirmed: [{ versionId: "v_flip", path: `${inside}/flip.mov`, quick: "q-flip" }], gone: [] });
  });

  it("a file in a folder the row leaves out is never fingerprinted, checked, indexed or counted", async () => {
    document.documentElement.dataset.macDevice = "mac_1";
    storage([{ path: "/Volumes/Tiny/Footage", leaveOut: ["- No Share"] }]);
    vi.clearAllMocks();
    const at = (n: string) => `/Volumes/Tiny/Footage/${n}`;
    m.importScan.mockResolvedValue([at("Day 1/a.mov"), at("Day 1/- NO SHARE/x/b.mov")].map((p, i) => ({ path: p, size: i + 1, mtime: 0 })));
    m.importPrint.mockImplementation(async (paths: string[]) => Object.fromEntries(paths.map((p) => [p, `q-${p.split("/").pop()}`])));
    m.checkUpload.mockResolvedValue({});
    m.indexOnMac.mockResolvedValue({ assetId: "a_new" });
    const steps: string[] = [];
    const library = { id: "lib", name: "Tiny Acrobatics", settings: {} } as unknown as LibrarySummary;
    expect(await lookForNew(library, (s) => steps.push(s))).toEqual({ added: 1, reconnected: 0, refused: [] });
    expect(m.importPrint.mock.calls.flatMap((c) => c[0] as string[])).toEqual([at("Day 1/a.mov")]);
    expect(m.checkUpload).toHaveBeenCalledTimes(1);
    expect(m.indexOnMac).toHaveBeenCalledTimes(1);
    expect(steps).toContain("Adding 1 of 1 from Footage");
  });

  it("only this Mac's path of a row counts: another computer's path to it never leaves a file out here", async () => {
    document.documentElement.dataset.macDevice = "mac_1";
    // on pc_2 the row is found a level up, so there "Footage" is a folder inside it
    storage([{ path: "/Volumes/Tiny/Footage", leaveOut: ["Footage"], reach: { pc_2: { path: "/Volumes/Tiny", at: 0 } } }]);
    vi.clearAllMocks();
    m.importScan.mockResolvedValue([{ path: "/Volumes/Tiny/Footage/a.mov", size: 1, mtime: 0 }]);
    m.importPrint.mockImplementation(async (paths: string[]) => Object.fromEntries(paths.map((p) => [p, "q-a"])));
    m.checkUpload.mockResolvedValue({});
    m.indexOnMac.mockResolvedValue({ assetId: "a_new" });
    const library = { id: "lib", name: "Tiny Acrobatics", settings: {} } as unknown as LibrarySummary;
    expect(await lookForNew(library, () => undefined)).toEqual({ added: 1, reconnected: 0, refused: [] });
  });

  it("a granted folder that can't be read says why, as before", async () => {
    document.documentElement.dataset.macDevice = "mac_1";
    storage([{ path: "/Volumes/Tiny/Footage" }]);
    vi.clearAllMocks();
    m.importScan.mockRejectedValue(new Error("That folder's disk isn't connected."));
    m.listMediaFolders.mockResolvedValue(["/Volumes/Tiny"]);
    const library = { id: "lib", name: "Tiny Acrobatics", settings: {} } as unknown as LibrarySummary;
    await expect(lookForNew(library, () => undefined)).rejects.toThrow("disk isn't connected");
  });

  it("says what it did in one line", () => {
    expect(lookedLine(3, 12)).toBe("Added 3 · reconnected 12");
    expect(lookedLine(0, 2)).toBe("Reconnected 2");
    expect(lookedLine(1, 0)).toBe("Added 1");
    expect(lookedLine(0, 0)).toBe("No new files");
  });
});

describe("Folders this Mac may not read yet", () => {
  const folder = (id: string, host: string, folderState?: string, role = "footage") => ({ id, role, origin: { host, path: `/Volumes/Tiny/${id}` }, folderState }) as never;
  const inMacApp = () => ((window as { webkit?: unknown }).webkit = { messageHandlers: { thisMac: { postMessage: vi.fn() } } });

  it("are this Mac's Media folders waiting for its OK; in a browser every computer's", () => {
    const view = { folders: [folder("Media", "mac_1", "needs_ok"), folder("Done", "mac_1", "ok"), folder("Other", "pc_2", "needs_ok"), folder("New", "mac_1"), folder("Projects", "mac_1", "needs_ok", "projects"), { ...(folder("Gone", "mac_9", "needs_ok") as object), missing: true } as never] };
    expect(waitingFolders(view, "mac_1").map((f) => f.id)).toEqual(["Media"]);
    expect(waitingFolders(view, undefined)).toEqual([]);
    expect(waitingFolders(view, undefined, true).map((f) => f.id)).toEqual(["Media", "Other"]);
  });

  /** The empty Media Library as the page draws it: the waiting folders (read from the server) and the drop box. */
  async function emptyLibrary(state: string) {
    vi.clearAllMocks();
    document.documentElement.dataset.macDevice = "mac_1";
    inMacApp();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ folders: [folder("Media", "mac_1", state)] }))));
    const Page = () => <EmptyDrop canAdd onChoose={() => undefined} waiting={useWaitingFolders("lib_1")} />;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(<Page />));
  }

  it("fill the middle of an empty Media Library with Allow on this Mac, allowed only on the press", async () => {
    await emptyLibrary("needs_ok");
    m.folderGrant.mockResolvedValue(true);
    expect(host!.textContent).toContain("Creator Toolset can't read Media yet; once allowed, its files are added to the Media Library.");
    expect(host!.textContent).not.toContain("Drop media here");
    expect(m.folderGrant).not.toHaveBeenCalled();
    await act(async () => host!.querySelector("button")!.click());
    expect(m.folderGrant).toHaveBeenCalledWith("/Volumes/Tiny/Media", "Media");
    expect(host!.textContent).toContain("Drop media here"); // allowed: the notice goes, the library fills as the Mac reads it
  });

  it("leave the empty Media Library as the drop box when the folder is read", async () => {
    await emptyLibrary("ok");
    expect(host!.textContent).toContain("Drop media here");
    expect(host!.textContent).not.toContain("can't read");
  });

  it("in a browser name the Mac that has to allow them, with no button", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ folders: [folder("Media", "mac_1", "needs_ok")] }))));
    const Bar = () => <CantRead {...useWaitingFolders()} />;
    host = document.createElement("div");
    root = createRoot(host);
    await act(async () => root!.render(<Bar />));
    expect(host.textContent).toBe("Creator Toolset can't read Media yet; open the Mac app on Studio Mac and press Allow on this Mac to add its files to the Media Library.");
    expect(host.querySelector("button")).toBeNull();
  });
});

describe("Use where they are", () => {
  it("copies each file whose folder the Mac app did not add (a file picked alone never adds its folder)", async () => {
    m.readWhereTheyAre.mockResolvedValueOnce(["/Volumes/Card"]);
    expect(await keepWhereTheyAre(["/Volumes/Card/a.mov", "/Users/tiny/Downloads/b.mov"], true, false)).toEqual(["/Users/tiny/Downloads/b.mov"]);
    vi.clearAllMocks();
  });
});

describe("videos dropped in the chat", () => {
  const lib = { id: "lib", settings: { upload: "none", blurFaces: false } } as unknown as LibrarySummary;
  beforeEach(() => {
    document.documentElement.dataset.macImport = "1";
    document.documentElement.dataset.macDevice = "mac_1";
    storage([{ path: "/Volumes/Tiny/Footage" }]);
    m.listLibraries.mockResolvedValue([lib]);
    m.getWatch.mockResolvedValue({ allowed: false });
  });

  it("asks only for videos from outside, and Use where they are puts them on the reading list", async () => {
    m.macReadFolders.mockResolvedValue({ folders: [], reads: [], readGiven: true });
    m.readWhereTheyAre.mockClear();
    const ask = vi.fn(async () => "ok" as const);
    await chatWhereTheyAre(["/Volumes/Tiny/Footage/a.mov"], ask);
    expect(ask).not.toHaveBeenCalled();
    await chatWhereTheyAre(["/Volumes/Card/b.mov"], ask);
    expect(m.readWhereTheyAre).toHaveBeenCalledWith(["/Volumes/Card/b.mov"]);
    // Copy: nothing changes now (a send uploads it as before); a server on this computer: no question
    await chatWhereTheyAre(["/Volumes/Card/b.mov"], async () => "other");
    m.getWatch.mockResolvedValueOnce({ allowed: true });
    await chatWhereTheyAre(["/Volumes/Card/c.mov"], ask);
    expect(m.readWhereTheyAre).toHaveBeenCalledTimes(1);
    expect(ask).toHaveBeenCalledTimes(1);
    // a self-hosted Server also reports watch.allowed for its admin, so chat drops on this Mac still ask
    const { useAuth } = await import("@/lib/auth");
    useAuth.setState({ kind: "server" });
    try {
      m.getWatch.mockResolvedValueOnce({ allowed: true });
      await chatWhereTheyAre(["/Volumes/Card/d.mov"], ask);
      expect(ask).toHaveBeenCalledTimes(2);
    } finally {
      useAuth.setState({ kind: "mac" });
    }
    m.macReadFolders.mockReset();
  });

  it("a send to the Media Library is added where this Mac reads it, a file from outside copied into Imports first, as the library's Upload setting says", async () => {
    m.macReadFolders.mockResolvedValue({ folders: ["/Volumes/Card"], reads: ["/Volumes/Card"], readGiven: true });
    m.addFromMac.mockResolvedValue({ assetId: "ast_1" });
    const f = new File(["x"], "b.mov");
    // pathOnMac returns undefined for a dropped File whose drop entry was already consumed: chatAddInPlace uses `at` directly
    m.pathOnMac.mockResolvedValue(undefined);
    expect(await chatAddInPlace(f, "/Volumes/Card/b.mov")).toEqual({ assetId: "ast_1" });
    expect(m.addFromMac.mock.calls.at(-1)!.slice(0, 3)).toEqual(["lib", f, "/Volumes/Card/b.mov"]);
    // from Downloads (audio file too): copied once into the Media folder's Imports/, read there
    storage([{ path: "/Volumes/Tiny/Footage" }]);
    const wav = new File(["riff"], "cafe bday.wav");
    m.checkUpload.mockResolvedValue({});
    m.importCopy.mockImplementation(async (_id: string, pairs: { from: string; to: string }[]) => ({ copied: pairs, failed: [] }));
    expect(await chatAddInPlace(wav, "/Users/tiny/Downloads/cafe bday.wav", "ws_2")).toEqual({ assetId: "ast_1" });
    expect(m.listLibraries).toHaveBeenLastCalledWith("ws_2");
    expect(m.importCopy.mock.calls.at(-1)![1][0].from).toBe("/Users/tiny/Downloads/cafe bday.wav");
    expect(m.addFromMac.mock.calls.at(-1)![2]).toMatch(/^\/Volumes\/Tiny\/Footage\/Imports\/.*cafe bday\.wav$/);
    expect(m.addFromMac.mock.calls.at(-1)![7]).toBe("ws_2");
    // a library that keeps the files on the server: still added from this Mac, which sends them by that setting
    m.listLibraries.mockResolvedValueOnce([{ ...lib, settings: { upload: "all" } }]);
    expect(await chatAddInPlace(f, "/Users/tiny/Downloads/b.mov")).toEqual({ assetId: "ast_1" });
    expect(m.addFromMac.mock.calls.at(-1)![4]).toBe("all");
    // team member's read-only library: falls back to normal upload
    m.listLibraries.mockResolvedValueOnce([{ ...lib, readOnly: true, canAdd: true }]);
    expect(await chatAddInPlace(f, "/Users/tiny/Downloads/b.mov")).toEqual({ fallback: true });
    // no Media folder to copy into: returns error (never silently falls back to raw upload)
    storage([]);
    expect(await chatAddInPlace(f, "/Users/tiny/Downloads/b.mov")).toEqual({ error: "Add a Media folder in Settings → Folders" });
    // cancelling the folder panel in chat returns Cancelled instead of pointing to Settings
    m.chooseCopyFolderOnMac.mockResolvedValueOnce(null);
    expect(await chatAddInPlace(f, "/Users/tiny/Downloads/b.mov")).toEqual({ error: "Cancelled" });
    // addFromMac failure: returns error, not fallback
    storage([{ path: "/Volumes/Tiny/Footage" }]);
    m.addFromMac.mockRejectedValueOnce(new Error("Drive disconnected"));
    expect(await chatAddInPlace(f, "/Volumes/Card/b.mov")).toEqual({ error: "Drive disconnected" });
    m.macReadFolders.mockReset();
  });

  it("chatAddInPlace accepts a MacFile, uses its quick fingerprint, forwards workspace to importCopy, and hands off to addFromMac", async () => {
    m.macReadFolders.mockResolvedValue({ folders: [], reads: [], readGiven: true });
    storage([{ path: "/Volumes/Tiny/Footage" }]);
    m.checkUpload.mockResolvedValue({});
    m.importCopy.mockImplementation(async (_id: string, pairs: { from: string; to: string }[]) => ({ copied: pairs, failed: [] }));
    m.addFromMac.mockResolvedValue({ assetId: "ast_mac" });
    const macFile = { url: "ctlocal://media/abc?ws=ws_9", name: "take.mov", size: 42_000, quick: "abc123" };
    expect(await chatAddInPlace(macFile, "/Users/tiny/Desktop/take.mov", "ws_9")).toEqual({ assetId: "ast_mac" });
    expect(m.checkUpload).toHaveBeenCalledWith("lib", 42_000, "mac:abc123", undefined, "ws_9");
    expect(m.importCopy.mock.calls.at(-1)![2]).toBe("ws_9");
    const copiedTo = m.importCopy.mock.calls.at(-1)![1][0].to as string;
    expect(m.addFromMac.mock.calls.at(-1)![2]).toBe(copiedTo);
    expect((m.addFromMac.mock.calls.at(-1)![1] as { url: string; quick: string }).quick).toBe("abc123");
    expect((m.addFromMac.mock.calls.at(-1)![1] as { url: string }).url).toContain("?ws=ws_9");
    expect(m.addFromMac.mock.calls.at(-1)![7]).toBe("ws_9");
    m.macReadFolders.mockReset();
  });
});

describe("the import rule, with no question", () => {
  async function answerWith(look: { from: "mac" | "browser"; paths?: Map<File, string> }, files: File[], onError = vi.fn(), copy = true) {
    let q!: ReturnType<typeof useImportQuestion>;
    const Host = () => {
      q = useImportQuestion({ serverHere: false, onError });
      return null;
    };
    host = document.createElement("div");
    root = createRoot(host);
    await act(async () => root!.render(<Host />));
    const outside = await q.outside(look as never, files);
    return { result: await q.answer(look as never, outside, copy), onError, outside };
  }
  const day = new Date().toISOString().slice(0, 10);
  const file = new File(["x"], "a.mp4");
  const mac = { from: "mac" as const, paths: new Map([[file, "/Users/tiny/Downloads/a.mp4"]]) };
  // a dropped folder's file: its webkitRelativePath is the folder's name and the file's path in it
  const inFolder = Object.defineProperty(new File(["x"], "b.mp4"), "webkitRelativePath", { value: "Shoot/b.mp4" });
  const folderMac = { from: "mac" as const, paths: new Map([[inFolder, "/Users/tiny/Downloads/Shoot/b.mp4"]]) };
  const inMedia = new File(["x"], "c.mp4");
  const mediaMac = { from: "mac" as const, paths: new Map([[inMedia, "/Volumes/Tiny/Footage/Shoot 2/c.mp4"]]) };

  beforeEach(() => {
    document.documentElement.dataset.macImport = "1";
    document.documentElement.dataset.macDevice = "mac_1";
  });

  it("copies a file from outside once into the first Media folder's Imports/, a folder's file with its folder's name", async () => {
    storage([{ path: "/Volumes/Tiny/Footage" }, { path: "/Volumes/Tiny/Footage 2" }]);
    const both = { from: "mac" as const, paths: new Map([...mac.paths, ...folderMac.paths]) };
    expect((await answerWith(both, [file, inFolder])).result).toEqual(
      new Map([
        [file, `/Volumes/Tiny/Footage/Imports/${day}/a.mp4`],
        [inFolder, `/Volumes/Tiny/Footage/Imports/${day}/Shoot/b.mp4`],
      ]),
    );
  });

  it("skips a Media folder whose drive isn't connected: the copy goes into the next one, and the sheet names that one", async () => {
    storage([{ path: "/Volumes/FOOTAGE/Media", folderState: "disk_away" }, { path: "/Volumes/Tiny/Footage", folderState: "ok" }]);
    const { result, outside } = await answerWith(mac, [file]);
    expect(outside.copyFolder).toBe("/Volumes/Tiny/Footage");
    expect(result).toEqual(new Map([[file, `/Volumes/Tiny/Footage/Imports/${day}/a.mp4`]]));
  });

  it("copies nothing of a file inside a Media folder (any depth): it is indexed where it is", async () => {
    storage([{ path: "/Volumes/Tiny/Footage" }]);
    expect((await answerWith(mediaMac, [inMedia])).result).toEqual(new Map());
    const both = { from: "mac" as const, paths: new Map([...mac.paths, ...mediaMac.paths]) };
    expect((await answerWith(both, [file, inMedia])).result).toEqual(new Map([[file, `/Volumes/Tiny/Footage/Imports/${day}/a.mp4`]]));
  });

  it("copies nothing from a folder allowed on this Mac; a dropped folder it reads is still copied", async () => {
    storage([{ path: "/Volumes/Tiny/Footage" }]);
    const nas = new File(["x"], "d.mp4");
    const nasMac = { from: "mac" as const, paths: new Map([[nas, "/Volumes/NAS/FOOTAGE/2025/d.mp4"], [file, "/Users/tiny/Downloads/a.mp4"]]) };
    m.macReadFolders.mockResolvedValueOnce({ folders: ["/Volumes/NAS/FOOTAGE", "/Users/tiny/Downloads"], reads: ["/Volumes/NAS/FOOTAGE"] });
    expect((await answerWith(nasMac, [nas, file])).result).toEqual(new Map([[file, `/Volumes/Tiny/Footage/Imports/${day}/a.mp4`]]));
  });

  it("a camera card on the reading list from an earlier add is still copied", async () => {
    storage([{ path: "/Volumes/Tiny/Footage" }]);
    const clip = new File(["x"], "DJI_0237_D.MP4");
    const card = { from: "mac" as const, paths: new Map([[clip, "/Volumes/SD_Card/DCIM/DJI_001/DJI_0237_D.MP4"]]) };
    m.macReadFolders.mockResolvedValueOnce({ folders: ["/Volumes/SD_Card/DCIM/DJI_001"], reads: ["/Volumes/SD_Card/DCIM/DJI_001"] });
    expect((await answerWith(card, [clip])).result).toEqual(new Map([[clip, `/Volumes/Tiny/Footage/Imports/${day}/DJI_0237_D.MP4`]]));
  });

  it("the sheet's Location: Use where they are reads their folder in place, Copy copies", async () => {
    storage([{ path: "/Volumes/Tiny/Footage" }]);
    const read = { folders: ["/Users/tiny/Downloads"], reads: [], readGiven: true };
    m.macReadFolders.mockResolvedValueOnce(read);
    m.readWhereTheyAre.mockResolvedValueOnce(["/Users/tiny/Downloads"]);
    expect((await answerWith(mac, [file], vi.fn(), false)).result).toEqual(new Map());
    expect(m.readWhereTheyAre).toHaveBeenCalledWith(["/Users/tiny/Downloads/a.mp4"]);
    m.macReadFolders.mockResolvedValueOnce(read);
    expect((await answerWith(mac, [file])).result).toEqual(new Map([[file, `/Volumes/Tiny/Footage/Imports/${day}/a.mp4`]]));
  });

  it("a Mac app that can't add to the reading list asks nothing and copies", async () => {
    storage([{ path: "/Volumes/Tiny/Footage" }]);
    m.chooseDialog.mockClear();
    m.macReadFolders.mockResolvedValueOnce({ folders: [], reads: [] });
    expect((await answerWith(mac, [file])).result).toEqual(new Map([[file, `/Volumes/Tiny/Footage/Imports/${day}/a.mp4`]]));
    expect(m.chooseDialog).not.toHaveBeenCalled();
  });

  it("a browser's files copy nothing", async () => {
    storage([{ path: "/Volumes/Tiny/Footage" }]);
    expect((await answerWith({ from: "browser" }, [file])).result).toEqual(new Map());
  });

  it("an older Mac app can't copy: the file is indexed where it is", async () => {
    delete document.documentElement.dataset.macImport;
    storage([{ path: "/Volumes/Tiny/Footage" }]);
    expect((await answerWith(mac, [file])).result).toEqual(new Map());
  });

  it("with no Media folder here, the folder chosen in the Mac's panel is added as one and the copy goes there", async () => {
    storage([]);
    m.chooseCopyFolderOnMac.mockResolvedValueOnce("/Volumes/Tiny/Footage");
    const { result, onError } = await answerWith(mac, [file]);
    expect(result).toEqual(new Map([[file, `/Volumes/Tiny/Footage/Imports/${day}/a.mp4`]]));
    expect(onError).not.toHaveBeenCalled();
    const post = vi.mocked(fetch).mock.calls.find(([, init]) => init?.method === "POST")!;
    expect(post[0]).toBe("/api/devices/storage/folders");
    expect(JSON.parse(String(post[1]!.body))).toEqual({ role: "footage", host: "mac_1", path: "/Volumes/Tiny/Footage" });
  });

  it("with no Media folder here, cancelling the panel adds nothing and says nothing", async () => {
    storage([]);
    m.chooseCopyFolderOnMac.mockResolvedValueOnce(null);
    const { result, onError } = await answerWith(mac, [file]);
    expect(result).toBeNull();
    expect(onError).not.toHaveBeenCalled();
  });

  it("pairs an unpaired Mac before adding the chosen Media folder", async () => {
    delete document.documentElement.dataset.macDevice;
    (window as { webkit?: unknown }).webkit = { messageHandlers: { thisMac: { postMessage: vi.fn() } } };
    storage([]);
    m.pairThisMac.mockResolvedValueOnce({ aiOn: false, paired: true, device: "mac_paired" });
    m.chooseCopyFolderOnMac.mockResolvedValueOnce("/Volumes/Tiny/Footage");
    const { result, onError } = await answerWith(mac, [file]);
    expect(result).toEqual(new Map([[file, `/Volumes/Tiny/Footage/Imports/${day}/a.mp4`]]));
    expect(onError).not.toHaveBeenCalled();
    const post = vi.mocked(fetch).mock.calls.find(([, init]) => init?.method === "POST")!;
    expect(JSON.parse(String(post[1]!.body))).toEqual({ role: "footage", host: "mac_paired", path: "/Volumes/Tiny/Footage" });
  });

  it("refuses choosing a folder that holds the source files and rolls back the Mac grant", async () => {
    storage([]);
    m.macReadFolders.mockClear();
    m.chooseCopyFolderOnMac.mockResolvedValueOnce("/Users/tiny/Downloads");
    const { result, onError } = await answerWith(mac, [file]);
    expect(result).toBeNull();
    expect(onError).toHaveBeenCalledWith(SAME_FOLDER_ERROR);
    expect(m.macReadFolders).toHaveBeenCalledWith("/Users/tiny/Downloads");
  });

  it("rolls back the Mac grant when registering the chosen folder fails", async () => {
    m.macReadFolders.mockClear();
    m.unchooseCopyFolder.mockClear();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_u: unknown, init?: RequestInit) =>
        init?.method === "POST"
          ? new Response(JSON.stringify({ error: "Folder already added" }), { status: 400 })
          : new Response(JSON.stringify({ folders: [] })),
      ),
    );
    m.chooseCopyFolderOnMac.mockResolvedValueOnce("/Volumes/Tiny/Footage");
    const { result, onError } = await answerWith(mac, [file]);
    expect(result).toBeNull();
    expect(onError).toHaveBeenCalledWith("Folder already added");
    expect(m.macReadFolders).toHaveBeenCalledWith("/Volumes/Tiny/Footage");
    expect(m.unchooseCopyFolder).not.toHaveBeenCalled();
  });

  it("preserves a pre-existing Mac read grant when rejecting or releasing a picked copy folder", async () => {
    m.macReadFolders.mockClear();
    m.unchooseCopyFolder.mockClear();
    m.macReadFolders.mockResolvedValueOnce({ folders: ["/Users/tiny/Downloads"], reads: [] });
    m.chooseCopyFolderOnMac.mockResolvedValueOnce("/Users/tiny/Downloads");
    expect(await pickCopyFolder(["/Users/tiny/Downloads/a.mp4"])).toEqual({ error: SAME_FOLDER_ERROR });
    expect(m.unchooseCopyFolder).toHaveBeenCalledWith("/Users/tiny/Downloads");
    expect(m.macReadFolders).not.toHaveBeenCalledWith("/Users/tiny/Downloads");

    m.macReadFolders.mockClear();
    m.unchooseCopyFolder.mockClear();
    releaseCopyFolder({ path: "/Volumes/SSD/Existing", existed: true });
    expect(m.unchooseCopyFolder).toHaveBeenCalledWith("/Volumes/SSD/Existing");
    expect(m.macReadFolders).not.toHaveBeenCalled();

    releaseCopyFolder({ path: "/Volumes/SSD/New", existed: false });
    expect(m.macReadFolders).toHaveBeenCalledWith("/Volumes/SSD/New");
    expect(m.unchooseCopyFolder).toHaveBeenCalledTimes(1);
  });

  it("detects standard camera card paths", () => {
    expect(isCameraCardPath("/Volumes/SD_CARD/DCIM/100MEDIA/DJI_0001.MP4")).toBe(true);
    expect(isCameraCardPath("/Volumes/Untitled/PRIVATE/M4ROOT/CLIP/C0001.MP4")).toBe(true);
    expect(isCameraCardPath("/Volumes/CAM/PRIVATE/AVCHD/BDMV/STREAM/00000.MTS")).toBe(true);
    expect(isCameraCardPath("/Users/tiny/Downloads/DCIM/a.mp4")).toBe(false);
    expect(isCameraCardPath("/Volumes/SSD/Footage/a.mp4")).toBe(false);
  });
});

describe("an edit's footage from this Mac (importPlace)", () => {
  const file = new File(["x"], "a.mp4");
  beforeEach(() => {
    document.documentElement.dataset.macImport = "1";
    document.documentElement.dataset.macDevice = "mac_1";
    storage([{ path: "/Volumes/Tiny/Footage" }]);
    m.pathOnMac.mockResolvedValue("/Users/tiny/Downloads/a.mp4");
    m.checkUpload.mockResolvedValue({});
  });

  it("copies a file from outside into Imports/<edit name>", async () => {
    m.importCopy.mockResolvedValue({ copied: [{ from: "/Users/tiny/Downloads/a.mp4", to: "/Volumes/Tiny/Footage/Imports/Summer reel/a.mp4" }], failed: [] });
    expect(await importPlace("lib", file, "Summer reel")).toBe("/Volumes/Tiny/Footage/Imports/Summer reel/a.mp4");
    expect(m.importCopy.mock.calls.at(-1)![1]).toEqual([{ from: "/Users/tiny/Downloads/a.mp4", to: "/Volumes/Tiny/Footage/Imports/Summer reel/a.mp4" }]);
  });

  it("a Mac app that doesn't copy into that Imports/ yet: the file is used where it is, never refused", async () => {
    m.importCopy.mockResolvedValue({ copied: [], failed: [{ from: "/Users/tiny/Downloads/a.mp4", error: "Not a folder this app copies into." }] });
    expect(await importPlace("lib", file, "Summer reel")).toBe("/Users/tiny/Downloads/a.mp4");
  });

  it("a file in a folder allowed on this Mac is used where it is", async () => {
    m.macReadFolders.mockResolvedValueOnce({ folders: ["/Users/tiny/Downloads"], reads: ["/Users/tiny/Downloads"] });
    m.importCopy.mockClear();
    expect(await importPlace("lib", file, "Summer reel")).toBe("/Users/tiny/Downloads/a.mp4");
    expect(m.importCopy).not.toHaveBeenCalled();
  });

  it("copyImports copies even from a globally allowed folder into this workspace's Imports", async () => {
    m.macReadFolders.mockResolvedValue({ folders: ["/Users/tiny/Downloads"], reads: ["/Users/tiny/Downloads"] });
    try {
      m.importCopy.mockResolvedValue({ copied: [{ from: "/Users/tiny/Downloads/a.mp4", to: "/Volumes/Tiny/Footage/Imports/Summer reel/a.mp4" }], failed: [] });
      expect(await importPlace("lib", file, "Summer reel", undefined, undefined, true)).toBe("/Volumes/Tiny/Footage/Imports/Summer reel/a.mp4");
    } finally {
      m.macReadFolders.mockResolvedValue(null);
    }
  });

  it("its drive away: the copy fails and says so", async () => {
    m.importCopy.mockResolvedValue({ copied: [], failed: [{ from: "/Users/tiny/Downloads/a.mp4", error: "Footage isn't connected." }] });
    await expect(importPlace("lib", file, "Summer reel")).rejects.toThrow("Footage isn't connected.");
  });

  it("cancelling the folder panel throws ImportCancelledError instead of asking for Settings", async () => {
    storage([]);
    m.chooseCopyFolderOnMac.mockResolvedValueOnce(null);
    await expect(importPlace("lib", file, "Summer reel")).rejects.toBeInstanceOf(ImportCancelledError);
  });
});
