import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LibrarySummary } from "@contracts/library";

const { askSavePlaceMock, canAskSavePlaceMock, alertDialogMock, macIndexOnlyMock, uploadFileMock } = vi.hoisted(() => ({
  askSavePlaceMock: vi.fn(),
  canAskSavePlaceMock: vi.fn(),
  alertDialogMock: vi.fn(),
  macIndexOnlyMock: vi.fn(),
  uploadFileMock: vi.fn(),
}));

vi.mock("@/lib/mac-record", async (actual) => ({
  ...(await actual<typeof import("@/lib/mac-record")>()),
  askSavePlace: askSavePlaceMock,
  canAskSavePlace: canAskSavePlaceMock,
}));
vi.mock("@/lib/dialogs", () => ({ alertDialog: alertDialogMock }));
vi.mock("@/lib/library", async (actual) => ({
  ...(await actual<typeof import("@/lib/library")>()),
  macIndexOnly: macIndexOnlyMock,
  uploadFile: uploadFileMock,
}));

import { setCurrentWorkspace } from "@/lib/current-workspace";
import { makeLibraryAction, targetLibrary, uploadScreenParts } from "./ScreenProjectPage";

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
    uploadFileMock.mockImplementation(async (_libId, file: File) => ({ assetId: `asset_${file.name}` }));
  });

  it("save-first (onMac): asks where to save, writes screen and camera, and indexes from saved paths without re-checking macIndexOnly", async () => {
    const library = lib("lib_mac", "none");
    macIndexOnlyMock.mockResolvedValue(true);
    const saveMade = vi.fn(async () => "/Users/a/Movies/Demo.mp4");
    const saveCamera = vi.fn(async () => "/Users/a/Movies/Demo (camera).mp4");
    const uploaded: string[] = [];

    const action = makeLibraryAction({
      label: "Send to Media Library",
      title: "",
      errorTitle: "Err",
      step: "Sending",
      recName: "Demo",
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
    expect(askSavePlaceMock).toHaveBeenCalledWith("Demo.mp4", false);

    // Switching workspace while rendering must not affect the export's workspace or macIndexOnly choice
    setCurrentWorkspace("ws_other");
    await action.run({ blob: video, name: "Demo", camera: cam }, vi.fn(), signal);

    expect(saveMade).toHaveBeenCalledWith(video, "Demo.mp4", signal);
    expect(saveCamera).toHaveBeenCalledWith(cam, signal, false);
    expect(macIndexOnlyMock).toHaveBeenCalledTimes(1);
    expect(uploadFileMock).toHaveBeenCalledTimes(2);
    expect(uploadFileMock.mock.calls[0][4]).toBe("/Users/a/Movies/Demo.mp4");
    expect(uploadFileMock.mock.calls[0][5]).toEqual({ onMac: true, workspace: "ws_start", signal });
    expect(uploadFileMock.mock.calls[1][4]).toBe("/Users/a/Movies/Demo (camera).mp4");
    expect(uploadFileMock.mock.calls[1][5]).toEqual({ onMac: true, workspace: "ws_start", signal });
    expect(uploaded).toEqual(["asset_Demo.mp4", "asset_Demo (camera).mp4"]);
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
    await action.run({ blob: video, name: "Demo" }, vi.fn(), signal);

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
    await action.run({ blob: video, name: "Demo", camera: cam }, vi.fn(), signal);

    expect(saveMade).toHaveBeenCalledTimes(1);
    expect(saveCamera).toHaveBeenCalledTimes(1);
    expect(finish).not.toHaveBeenCalled();
    expect(uploadFileMock).not.toHaveBeenCalled();
  });
});
