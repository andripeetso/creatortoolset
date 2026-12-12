import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LibrarySummary } from "@contracts/library";

const {
  askSavePlaceMock,
  canAskCompanionSaveMock,
  canAskSavePlaceMock,
  alertDialogMock,
  macIndexOnlyMock,
  uploadFileMock,
  listLibrariesMock,
  uploadClipMock,
  uploadReviewFileMock,
  toastSuccessMock,
  openInWorkspaceMock,
  importSourceHereMock,
  tellRecorderMock,
} = vi.hoisted(() => ({
  tellRecorderMock: vi.fn(),
  importSourceHereMock: vi.fn(),
  askSavePlaceMock: vi.fn(),
  canAskCompanionSaveMock: vi.fn(),
  canAskSavePlaceMock: vi.fn(),
  alertDialogMock: vi.fn(),
  macIndexOnlyMock: vi.fn(),
  uploadFileMock: vi.fn(),
  listLibrariesMock: vi.fn(),
  uploadClipMock: vi.fn(),
  uploadReviewFileMock: vi.fn(),
  toastSuccessMock: vi.fn(),
  openInWorkspaceMock: vi.fn(),
}));

vi.mock("@/lib/mac-record", async (actual) => ({
  ...(await actual<typeof import("@/lib/mac-record")>()),
  askSavePlace: askSavePlaceMock,
  canAskCompanionSave: canAskCompanionSaveMock,
  canAskSavePlace: canAskSavePlaceMock,
  tellRecorder: tellRecorderMock,
}));
vi.mock("@/lib/dialogs", () => ({ alertDialog: alertDialogMock }));
vi.mock("@/lib/library", async (actual) => ({
  ...(await actual<typeof import("@/lib/library")>()),
  macIndexOnly: macIndexOnlyMock,
  uploadFile: uploadFileMock,
  listLibraries: listLibrariesMock,
}));
vi.mock("@/lib/clips", () => ({ uploadClip: uploadClipMock }));
vi.mock("@/lib/review", () => ({ uploadReviewFile: uploadReviewFileMock }));
vi.mock("@/pages/library/Import", async (actual) => ({
  ...(await actual<typeof import("@/pages/library/Import")>()),
  importSourceHere: importSourceHereMock,
}));
vi.mock("sonner", () => ({ toast: { success: toastSuccessMock } }));
vi.mock("@/lib/page-workspace", async (actual) => ({
  ...(await actual<typeof import("@/lib/page-workspace")>()),
  openInWorkspace: openInWorkspaceMock,
}));

import { setCurrentWorkspace } from "@/lib/current-workspace";
import { makeLibraryAction, makeNoteAction, makeReviewAction, resolveRecordingWorkspace, saveCompanionCamera, targetLibrary, uploadScreenParts } from "./ScreenProjectPage";

const lib = (id: string, upload: string, extra?: Partial<LibrarySummary>) =>
  ({ id, settings: { upload }, ...extra }) as unknown as LibrarySummary;

describe("targetLibrary", () => {
  it("picks the first writable library, including an owner's local-only library", () => {
    expect(targetLibrary([lib("lib_1", "all")]).id).toBe("lib_1");
    expect(targetLibrary([lib("lib_2", "none")]).id).toBe("lib_2");
    expect(targetLibrary([lib("lib_3", "proxies", { readOnly: true, canAdd: true })]).id).toBe("lib_3");
  });

  it("refuses when there is no writable library or upload is off for a team member", () => {
    expect(() => targetLibrary([])).toThrow("No Media Library");
    expect(() => targetLibrary([lib("lib_1", "all", { readOnly: true })])).toThrow("No Media Library");
    expect(() => targetLibrary([lib("lib_1", "none", { readOnly: true, canAdd: true })])).toThrow("Upload is off");
  });
});

describe("makeLibraryAction + uploadScreenParts", () => {
  const signal = new AbortController().signal;
  const video = new Blob(["screen"], { type: "video/mp4" });
  const cam = new Blob(["camera"], { type: "video/mp4" });

  beforeEach(() => {
    vi.clearAllMocks();
    setCurrentWorkspace("ws_start");
    canAskSavePlaceMock.mockReturnValue(true);
    askSavePlaceMock.mockResolvedValue(true);
    importSourceHereMock.mockResolvedValue(undefined);
    uploadFileMock.mockImplementation(async (_libId, file: File) => ({ assetId: `asset_${file.name}` }));
  });

  it.each(["guide", "notes"] as const)("files the edit before sending to %s, even after switching workspaces", async (dest) => {
    const navigate = vi.fn();
    const progress = vi.fn();
    listLibrariesMock.mockResolvedValue([lib("lib_a", "all")]);
    macIndexOnlyMock.mockResolvedValue(false);
    uploadClipMock.mockResolvedValueOnce({ id: "note-1" }).mockResolvedValueOnce({ id: "note-2" });
    vi.stubGlobal("window", { location: { pathname: "/record/rec-1" } });
    try {
      const action = makeNoteAction({ recId: "rec-1", navigate }, dest, { saveMade: vi.fn(), saveCamera: vi.fn() });
      expect(!!action.singleFile).toBe(dest === "guide");
      expect(await action.before!("Demo", !action.singleFile, "ws_start")).toBe(true);
      setCurrentWorkspace("ws_other");
      await action.run({ name: "Demo", blob: video, workspace: "ws_start", camera: action.singleFile ? undefined : cam }, progress, signal);
      expect(listLibrariesMock).toHaveBeenCalledWith("ws_start");
      expect(uploadFileMock).toHaveBeenCalledTimes(dest === "guide" ? 1 : 2);
      expect(uploadFileMock.mock.calls.at(-1)![5]).toMatchObject({ workspace: "ws_start", signal });
      expect(uploadFileMock.mock.invocationCallOrder.at(-1)).toBeLessThan(uploadClipMock.mock.invocationCallOrder[0]);
      expect(uploadClipMock).toHaveBeenNthCalledWith(1, video, "Demo.mp4", "video/mp4", expect.any(Function), { workspace: "ws_start", signal });
      expect(uploadClipMock).toHaveBeenCalledTimes(dest === "guide" ? 1 : 2);
      expect(navigate).not.toHaveBeenCalled();
      toastSuccessMock.mock.calls[0][1].action.onClick();
      expect(openInWorkspaceMock).toHaveBeenCalledWith(navigate, dest === "guide" ? "/guides?clip=note-1" : "/clips/note-1", "ws_start");
    } finally {
      vi.unstubAllGlobals();
      uploadClipMock.mockReset();
      setCurrentWorkspace(null);
    }
  });

  it("stops after filing the edit if cancelled before the note starts", async () => {
    const controller = new AbortController();
    listLibrariesMock.mockResolvedValue([lib("lib_a", "all")]);
    macIndexOnlyMock.mockResolvedValue(false);
    uploadFileMock.mockImplementationOnce(async () => { controller.abort(); return { assetId: "asset_1" }; });
    const action = makeNoteAction({ navigate: vi.fn() }, "notes", { saveMade: vi.fn(), saveCamera: vi.fn() });
    await action.before!("Demo", false);
    await expect(action.run({ name: "Demo", blob: video }, vi.fn(), controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(uploadClipMock).not.toHaveBeenCalled();
  });

  it("a recording's own files indexed in place: the app is told, so the library may read them; a copy tells it nothing", async () => {
    const parts = [{ blob: video, name: "Demo (screen).mp4", path: "/rec/r1/screen.mp4" }];
    macIndexOnlyMock.mockResolvedValue(false);
    await uploadScreenParts("lib_1", parts, vi.fn(), { recording: "r1" });
    expect(tellRecorderMock).not.toHaveBeenCalled();
    macIndexOnlyMock.mockResolvedValue(true);
    await uploadScreenParts("lib_1", parts, vi.fn());   // an export's file, saved in a Media folder
    expect(tellRecorderMock).not.toHaveBeenCalled();
    await uploadScreenParts("lib_1", parts, vi.fn(), { recording: "r1" });
    expect(tellRecorderMock).toHaveBeenCalledWith("send:r1");
    expect(uploadFileMock.mock.calls[2][4]).toBe("/rec/r1/screen.mp4");
  });

  it("save-first (onMac): asks once upfront with explanation + companion camera, writes both, and indexes from saved paths without re-checking macIndexOnly", async () => {
    const library = lib("lib_mac", "none");
    macIndexOnlyMock.mockResolvedValue(true);
    const saveMade = vi.fn(async () => "/Users/a/Movies/Renamed.mp4");
    const saveCamera = vi.fn(async () => "/Users/a/Movies/Renamed (camera).mp4");
    const uploaded: string[] = [];

    const action = makeLibraryAction({
      label: "Send to Media Library",
      title: "",
      errorTitle: "Err",
      step: "Sending",
      recName: "Demo",
      workspaceName: "Tiny Homes",
      saveMade,
      saveCamera,
      resolve: async () => ({ libraryId: library.id, library }),
      finish: async ({ libraryId }, parts, onPct, opts) => {
        uploaded.push(...(await uploadScreenParts(libraryId, parts, onPct, opts)));
      },
    });

    expect(await action.before!("Demo", true)).toBe(true);
    expect(macIndexOnlyMock).toHaveBeenCalledTimes(1);
    expect(macIndexOnlyMock).toHaveBeenCalledWith(library, "ws_start");
    expect(askSavePlaceMock).toHaveBeenCalledWith("Demo.mp4", {
      reveal: false,
      cameraName: "Demo (camera).mp4",
      message: expect.stringContaining("Tiny Homes"),
    });
    expect(askSavePlaceMock.mock.calls[0][1].message).toContain("(camera)");
    expect(askSavePlaceMock.mock.calls[0][1].dir).toBeUndefined();   // no Source media folder on this Mac: the panel asks

    // Switching workspace while rendering must not affect the export's workspace or macIndexOnly choice
    setCurrentWorkspace("ws_other");
    await action.run({ blob: video, name: "Demo", camera: cam, workspace: "ws_start" }, vi.fn(), signal);

    expect(saveMade).toHaveBeenCalledWith(video, "Demo.mp4", signal);
    expect(saveCamera).toHaveBeenCalledWith(cam, "Demo (camera).mp4", signal, false);
    expect(macIndexOnlyMock).toHaveBeenCalledTimes(1);
    expect(uploadFileMock).toHaveBeenCalledTimes(2);
    expect(uploadFileMock.mock.calls[0][4]).toBe("/Users/a/Movies/Renamed.mp4");
    expect(uploadFileMock.mock.calls[0][5]).toEqual({ onMac: true, workspace: "ws_start", signal });
    expect(uploadFileMock.mock.calls[1][4]).toBe("/Users/a/Movies/Renamed (camera).mp4");
    expect(uploadFileMock.mock.calls[1][5]).toEqual({ onMac: true, workspace: "ws_start", signal });
    expect(uploaded).toEqual(["asset_Renamed.mp4", "asset_Renamed (camera).mp4"]);
  });

  it("save-first with a Source media folder on this Mac: goes to its Imports/<recording>/ with nothing asked, and a folder that can't be written into stops with the app's line", async () => {
    const library = lib("lib_mac", "none");
    macIndexOnlyMock.mockResolvedValue(true);
    importSourceHereMock.mockResolvedValue("/Users/a/Movies/Creator Toolset/Tiny Homes/Source media");
    const action = makeLibraryAction({
      label: "Send to Media Library",
      title: "",
      errorTitle: "Err",
      step: "Sending",
      recName: "Demo",
      saveMade: vi.fn(),
      saveCamera: vi.fn(),
      resolve: async () => ({ libraryId: library.id, library }),
      finish: vi.fn(),
    });

    expect(await action.before!("Demo (zoomed)", false)).toBe(true);
    expect(importSourceHereMock).toHaveBeenCalledWith("ws_start");
    expect(askSavePlaceMock.mock.calls[0][1].dir).toBe("/Users/a/Movies/Creator Toolset/Tiny Homes/Source media/Imports/Demo");

    askSavePlaceMock.mockRejectedValueOnce(new Error("MEDIA isn't connected."));
    expect(await action.before!("Demo (zoomed)", false)).toBe(false);
    expect(alertDialogMock).toHaveBeenCalledWith({ title: "Err", body: "MEDIA isn't connected." });
  });

  it("direct upload (non-onMac): skips save dialogs and pins the originating workspace if switched mid-render", async () => {
    const library = lib("lib_cloud", "all");
    macIndexOnlyMock.mockResolvedValue(false);
    const saveMade = vi.fn();
    const saveCamera = vi.fn();

    const action = makeLibraryAction({
      label: "Send to Media Library",
      title: "",
      errorTitle: "Err",
      step: "Sending",
      saveMade,
      saveCamera,
      resolve: async () => ({ libraryId: library.id, library }),
      finish: async ({ libraryId }, parts, onPct, opts) => {
        await uploadScreenParts(libraryId, parts, onPct, opts);
      },
    });

    expect(await action.before!("Demo", false)).toBe(true);
    expect(askSavePlaceMock).not.toHaveBeenCalled();

    setCurrentWorkspace("ws_other");
    await action.run({ blob: video, name: "Demo", workspace: "ws_start" }, vi.fn(), signal);

    expect(saveMade).not.toHaveBeenCalled();
    expect(saveCamera).not.toHaveBeenCalled();
    expect(macIndexOnlyMock).toHaveBeenCalledTimes(1);
    expect(uploadFileMock).toHaveBeenCalledTimes(1);
    expect(uploadFileMock.mock.calls[0][4]).toBeUndefined();
    expect(uploadFileMock.mock.calls[0][5]).toEqual({ onMac: false, workspace: "ws_start", signal });
  });

  it("aborts cleanly without uploading when the camera save dialog is cancelled", async () => {
    const library = lib("lib_mac", "none");
    macIndexOnlyMock.mockResolvedValue(true);
    const saveMade = vi.fn(async () => "/Users/a/Movies/Demo.mp4");
    const saveCamera = vi.fn(async () => false as const);
    const finish = vi.fn();

    const action = makeLibraryAction({
      label: "Send to Media Library",
      title: "",
      errorTitle: "Err",
      step: "Sending",
      saveMade,
      saveCamera,
      resolve: async () => ({ libraryId: library.id, library }),
      finish,
    });

    expect(await action.before!("Demo", true)).toBe(true);
    await action.run({ blob: video, name: "Demo", camera: cam, workspace: "ws_start" }, vi.fn(), signal);

    expect(saveMade).toHaveBeenCalledTimes(1);
    expect(saveCamera).toHaveBeenCalledTimes(1);
    expect(finish).not.toHaveBeenCalled();
    expect(uploadFileMock).not.toHaveBeenCalled();
  });
});

describe("saveCompanionCamera", () => {
  const signal = new AbortController().signal;
  const cam = new Blob(["camera"], { type: "video/mp4" });

  beforeEach(() => {
    vi.clearAllMocks();
    canAskSavePlaceMock.mockReturnValue(true);
    askSavePlaceMock.mockResolvedValue(true);
  });

  it("prompts on an older app and returns false without saving if cancelled", async () => {
    canAskCompanionSaveMock.mockReturnValue(false);
    askSavePlaceMock.mockResolvedValueOnce(false);
    const saveMade = vi.fn();

    const cancelled = await saveCompanionCamera(cam, "Demo (camera).mp4", signal, saveMade, false);
    expect(askSavePlaceMock).toHaveBeenCalledWith("Demo (camera).mp4", false);
    expect(saveMade).not.toHaveBeenCalled();
    expect(cancelled).toBe(false);

    askSavePlaceMock.mockResolvedValueOnce(true);
    saveMade.mockResolvedValueOnce("/Users/a/Movies/Demo (camera).mp4");
    const saved = await saveCompanionCamera(cam, "Demo (camera).mp4", signal, saveMade, true);
    expect(askSavePlaceMock).toHaveBeenLastCalledWith("Demo (camera).mp4", true);
    expect(saved).toBe("/Users/a/Movies/Demo (camera).mp4");
  });
});

describe("resolveRecordingWorkspace", () => {
  const projectIds = ["ws_a", "ws_b", "ws_c"];

  it("defers to ?ws= when present and follows state > active export > recording workspace otherwise", () => {
    expect(resolveRecordingWorkspace({ search: "?ws=ws_a", state: { workspace: "ws_b" }, recWorkspace: "ws_c", projectIds })).toBeNull();
    expect(resolveRecordingWorkspace({ search: "", state: { workspace: "ws_b" }, exportWorkspace: "ws_a", recWorkspace: "ws_c", projectIds })).toBe("ws_b");
    expect(resolveRecordingWorkspace({ search: "", state: null, exportWorkspace: "ws_a", recWorkspace: "ws_c", projectIds })).toBe("ws_a");
    expect(resolveRecordingWorkspace({ search: "", state: null, exportWorkspace: null, recWorkspace: "ws_c", projectIds })).toBe("ws_c");
  });

  it("ignores unknown or missing workspace ids", () => {
    expect(resolveRecordingWorkspace({ search: "", state: null, recWorkspace: "ws_deleted", projectIds })).toBeNull();
    expect(resolveRecordingWorkspace({ search: "", state: null, recWorkspace: null, projectIds })).toBeNull();
  });
});

describe("makeReviewAction", () => {
  it("uploads to the workspace the export started in, and offers Open there once the window has switched away", async () => {
    uploadReviewFileMock.mockReset().mockResolvedValue({ id: "asset-1" });
    toastSuccessMock.mockReset();
    openInWorkspaceMock.mockReset();
    const navigate = vi.fn();
    vi.stubGlobal("window", { location: { pathname: "/record/rec-1" } });
    setCurrentWorkspace("ws-b");   // switched while it rendered, still on the recording's page
    try {
      const action = makeReviewAction({ recId: "rec-1", recName: "Demo", navigate: navigate as never });
      await action.run({ blob: new Blob(["v"]), name: "Demo (zoomed)", workspace: "ws-a" }, vi.fn(), new AbortController().signal);
      expect(uploadReviewFileMock).toHaveBeenCalledWith(expect.any(File), expect.any(Function), expect.objectContaining({ workspace: "ws-a" }));
      expect(navigate).not.toHaveBeenCalled();
      toastSuccessMock.mock.calls[0][1].action.onClick();
      expect(openInWorkspaceMock).toHaveBeenCalledWith(navigate, "/review/asset-1", "ws-a");

      // still in its workspace: goes straight to the new video
      setCurrentWorkspace("ws-a");
      await action.run({ blob: new Blob(["v"]), name: "Demo (zoomed)", workspace: "ws-a" }, vi.fn(), new AbortController().signal);
      expect(navigate).toHaveBeenCalledWith("/review/asset-1");
    } finally {
      setCurrentWorkspace(null);
      vi.unstubAllGlobals();
    }
  });
});
