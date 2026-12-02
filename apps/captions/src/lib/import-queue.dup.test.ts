// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Upload } from "@/pages/library/Uploads";

const mockLibrary = vi.hoisted(() => ({
  audioOf: vi.fn(() => ({})),
  changeFolderItems: vi.fn(),
  checkUpload: vi.fn(),
  getEstimate: vi.fn(),
  uploadFile: vi.fn(),
}));
const mockUploads = vi.hoisted(() => ({
  alreadyThere: vi.fn(),
}));

vi.mock("@/lib/library", () => mockLibrary);
vi.mock("@/lib/onMac", () => ({
  quickPrint: vi.fn(async () => "a".repeat(64)),
  shapeOf: vi.fn(async () => undefined),
  thumbOf: vi.fn(async () => null),
}));
vi.mock("@/lib/thisMac", () => ({
  importCancel: vi.fn(),
  importCopy: vi.fn(),
  importProgress: vi.fn(),
  NOT_A_COPY_FOLDER: "NOT_A_COPY_FOLDER",
  pathOnMac: vi.fn(async () => undefined),
}));
vi.mock("@/pages/library/Placeholders", () => ({
  going: (u: Upload) => u.status === "waiting" || u.status === "checking" || u.status === "copying" || u.status === "uploading",
}));
vi.mock("@/pages/library/Uploads", () => mockUploads);

import { addImports, dismissImports, onImported, resetImportQueue, useImportQueue } from "./import-queue";

const file = (name: string) => new File(["x".repeat(10)], name, { type: "video/mp4" });
const settled = () =>
  vi.waitFor(() => {
    const items = useImportQueue.getState().items;
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((u) => !["waiting", "checking", "copying", "uploading"].includes(u.status))).toBe(true);
  });

beforeEach(() => {
  vi.clearAllMocks();
  resetImportQueue();
});
afterEach(() => resetImportQueue());

describe("import-queue duplicate filing and failure handling", () => {
  it("files an upfront duplicate into the open folder and marks it added", async () => {
    mockUploads.alreadyThere.mockResolvedValue("a_existing");
    mockLibrary.changeFolderItems.mockResolvedValue({ added: 1 });
    const landed = vi.fn();
    const off = onImported(landed);
    try {
      addImports([file("clip.mp4")], { libraryId: "lib_1", folderId: "col_1", mac: false, cost: false });
      await settled();
      expect(mockLibrary.changeFolderItems).toHaveBeenCalledWith("lib_1", "col_1", ["a_existing"], true);
      expect(useImportQueue.getState().items[0]).toMatchObject({ status: "added", assetId: "a_existing" });
      expect(landed).toHaveBeenCalledWith("lib_1", "col_1");
    } finally {
      off();
    }
  });

  it("marks an upfront duplicate as duplicate when already in that folder or when folder editing returns not_found", async () => {
    mockUploads.alreadyThere.mockResolvedValue("a_existing");
    mockLibrary.changeFolderItems.mockResolvedValueOnce({ added: 0 }).mockRejectedValueOnce(Object.assign(new Error("Not found"), { code: "not_found" }));
    addImports([file("one.mp4"), file("two.mp4")], { libraryId: "lib_1", folderId: "col_1", mac: false, cost: false });
    await settled();
    expect(useImportQueue.getState().items.map((u) => u.status)).toEqual(["duplicate", "duplicate"]);
    dismissImports(useImportQueue.getState().items.map((u) => u.key));
    expect(useImportQueue.getState().items).toHaveLength(0);
  });

  it("marks the item failed (retryable) instead of duplicate when changeFolderItems hits a network/server error", async () => {
    mockUploads.alreadyThere.mockResolvedValue("a_existing");
    mockLibrary.changeFolderItems.mockRejectedValue(new Error("Request failed (500)"));
    addImports([file("clip.mp4")], { libraryId: "lib_1", folderId: "col_1", mac: false, cost: false });
    await settled();
    expect(useImportQueue.getState().items[0]).toMatchObject({ status: "failed", error: "Request failed (500)", final: false });
  });

  it("treats uploadFile { duplicateOf, filed: true } as added and in_trash errors as final", async () => {
    mockUploads.alreadyThere.mockResolvedValue(null);
    mockLibrary.uploadFile
      .mockResolvedValueOnce({ duplicateOf: "a_filed", filed: true })
      .mockRejectedValueOnce(Object.assign(new Error("In the trash in the Media Library: restore it there to use it"), { code: "in_trash" }));
    addImports([file("filed.mp4"), file("trashed.mp4")], { libraryId: "lib_1", folderId: "col_1", mac: false, cost: false });
    await settled();
    const [first, second] = useImportQueue.getState().items;
    expect(first).toMatchObject({ status: "added", assetId: "a_filed" });
    expect(second).toMatchObject({ status: "failed", final: true, error: expect.stringMatching(/trash/i) });
  });
});
