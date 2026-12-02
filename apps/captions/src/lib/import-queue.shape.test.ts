// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";

// A drop's card takes the file's shape as soon as its metadata is read, while the file still waits to go in.
vi.mock("@/lib/onMac", () => ({
  quickPrint: async () => "q",
  shapeOf: async (f: File) => (f.name.includes("wide") ? 16 / 9 : 9 / 16),
  thumbOf: async (f: File, p?: string) => (f.name.endsWith(".wav") ? null : `data:${f.name}${p ? `@${p}` : ""}`),
}));
vi.mock("@/lib/library", () => ({
  audioOf: () => ({}),
  checkUpload: () => new Promise(() => {}),
  getEstimate: async () => ({ steps: [] }),
  uploadFile: () => new Promise(() => {}),
}));
vi.mock("@/pages/library/Uploads", () => ({ alreadyThere: () => new Promise(() => {}) }));

const { addImports, resetImportQueue, useImportQueue } = await import("./import-queue");

afterEach(() => resetImportQueue());

describe("a drop's file shape", () => {
  it("is on its queue item once read, before the file is sent", async () => {
    addImports([new File(["x"], "Tiny wide.mp4", { type: "video/mp4" }), new File(["x"], "Tiny tall.mov", { type: "video/quicktime" })], { libraryId: "lib_1", mac: false, cost: false });
    await vi.waitFor(() => expect(useImportQueue.getState().items.map((u) => u.aspect)).toEqual([16 / 9, 9 / 16]));
    expect(useImportQueue.getState().items.every((u) => u.status === "waiting" || u.status === "checking")).toBe(true);
  });

  it("has its card picture once read (with its Mac path when known), before the file is sent; none for sound", async () => {
    const raw = new File(["x"], "shot.HEIC");
    const wav = new File(["x"], "voice.wav");
    addImports([raw, wav], { libraryId: "lib_1", mac: false, cost: false, paths: new Map([[raw, "/Volumes/Card/shot.HEIC"]]) });
    await vi.waitFor(() => expect(useImportQueue.getState().items[0]!.thumb).toBe("data:shot.HEIC@/Volumes/Card/shot.HEIC"));
    expect(useImportQueue.getState().items[1]!.thumb).toBeUndefined();
  });

  it("marks photos with macImage when macImages is set while videos and audio still send", () => {
    addImports(
      [new File(["x"], "clip.mp4"), new File(["x"], "photo.JPG"), new File(["x"], "shot.CR3"), new File(["x"], "voice.wav")],
      { libraryId: "lib_1", mac: false, macImages: true, cost: false },
    );
    expect(useImportQueue.getState().items.map((u) => [u.file.name, u.mac, !!u.macImage])).toEqual([
      ["clip.mp4", false, false],
      ["photo.JPG", false, true],
      ["shot.CR3", false, true],
      ["voice.wav", false, false],
    ]);
  });
});
