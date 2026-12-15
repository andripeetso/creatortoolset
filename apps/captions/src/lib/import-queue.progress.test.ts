// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  importCopy: vi.fn(),
  importProgress: vi.fn(),
  importCancel: vi.fn(async () => ({})),
  uploadFile: vi.fn(),
  thumbOf: vi.fn(async () => null as { thumb: string; aspect: number } | null),
}));

vi.mock("@/lib/thisMac", async (orig) => ({
  ...(await orig<typeof import("@/lib/thisMac")>()),
  importCopy: m.importCopy,
  importProgress: m.importProgress,
  importCancel: m.importCancel,
}));

vi.mock("@/lib/onMac", () => ({
  quickPrint: async () => "q",
  thumbOf: m.thumbOf,
}));

vi.mock("@/lib/library", () => ({
  audioOf: () => ({}),
  checkUpload: async () => ({}),
  changeFolderItems: async () => ({ added: 0 }),
  getEstimate: async () => ({ steps: [] }),
  uploadFile: m.uploadFile,
}));

vi.mock("@/pages/library/Uploads", () => ({ alreadyThere: async () => null }));

const { clearDropPreviews, getDropPreview } = await import("@/lib/drop-thumbs");
const { addImports, cancelImports, onImported, resetImportQueue, retryImport, useImportQueue } = await import("./import-queue");

afterEach(() => {
  vi.useRealTimers();
  resetImportQueue();
  clearDropPreviews();
  m.importCopy.mockReset();
  m.importProgress.mockReset();
  m.uploadFile.mockReset();
  m.thumbOf.mockReset();
  m.thumbOf.mockResolvedValue(null);
});

describe("import-queue copy and indexing progress", () => {
  it("keeps the destination and workspace for Retry instead of indexing a card when the Mac refuses a copy", async () => {
    const file = new File(["x"], "clip.mov");
    const from = "/Volumes/Card/DCIM/clip.mov";
    const to = "/Volumes/Media/A-roll/Summer/clip.mov";
    m.importCopy.mockResolvedValueOnce({ copied: [], failed: [{ from, error: "Not a folder this app copies into." }] })
      .mockResolvedValueOnce({ copied: [{ from, to }], failed: [] });
    const [key] = addImports([file], {
      libraryId: "lib_1", folderId: "col_summer", workspace: "tiny", mac: true, cost: false,
      paths: new Map([[file, from]]), copies: new Map([[file, to]]),
    });
    await vi.waitFor(() => expect(useImportQueue.getState().items[0]).toMatchObject({ status: "failed", copyTo: to }));
    expect(m.uploadFile).not.toHaveBeenCalled();
    m.uploadFile.mockResolvedValueOnce({ assetId: "ast_1" });
    retryImport(key!);
    await vi.waitFor(() => expect(useImportQueue.getState().items[0]?.status).toBe("added"));
    expect(m.importCopy).toHaveBeenLastCalledWith(expect.any(String), [{ from, to }], "tiny");
    expect(m.uploadFile).toHaveBeenCalledWith("lib_1", file, expect.any(Function), "col_summer", to, expect.objectContaining({ workspace: "tiny" }));
  });

  it("cancels the rest of a batch but still reports the server's in-place result", async () => {
    let finish!: () => void;
    const saving = new Promise<void>((resolve) => { finish = resolve; });
    m.uploadFile.mockImplementation(async (_lib, file, _progress, _folder, _path, opts) => {
      if (file.name === "one.mov") opts.onFinishing(true);
      await saving;
      return { assetId: "one", versionId: "v1" };
    });
    const landed = vi.fn();
    const off = onImported(landed);
    try {
      const files = ["one.mov", "two.mov"].map((name) => new File(["x"], name));
      const keys = addImports(files, { libraryId: "lib_1", mac: true, cost: false, paths: new Map(files.map((f) => [f, "/media/" + f.name])) });
      const items = () => useImportQueue.getState().items;
      expect(items()[0]?.finishing).toBe(true);
      cancelImports(keys);
      expect(items().map((u) => u.status)).toEqual(["uploading", "cancelled"]);
      expect(m.uploadFile.mock.calls[0]![5].signal.aborted).toBe(false);
      finish();
      await vi.waitFor(() => expect(items()[0]?.status).toBe("added"));
      expect(landed).toHaveBeenCalledTimes(1);
    } finally {
      finish();
      off();
    }
  });

  it("hands off a picture and its shape from one decode without asking the picker again", async () => {
    const file = new File(["photo"], "Tiny.jpg", { type: "image/jpeg" });
    const preview = { thumb: "data:image/jpeg;base64,TINY", aspect: 1.5 };
    m.thumbOf.mockResolvedValueOnce(preview);
    m.uploadFile.mockResolvedValueOnce({ assetId: "photo", versionId: "v_photo" });
    const keys = addImports([file], { libraryId: "lib_1", mac: false, cost: false });
    await vi.waitFor(() => expect(getDropPreview("v_photo")).toEqual(preview));
    expect(keys).toEqual(useImportQueue.getState().items.map((u) => u.key));
    expect(m.thumbOf).toHaveBeenCalledTimes(1);
    expect(m.uploadFile.mock.calls[0]![4]).toBeNull();
  });

  it("advances copy progress smoothly and never rewinds when importProgress returns { bytes: 0, of: 0 }", async () => {
    vi.useFakeTimers();
    const file = new File([new Uint8Array(1000)], "DJI_0001.MP4", { type: "video/mp4" });
    let finishCopy!: (r: { copied: { from: string; to: string }[]; failed: [] }) => void;
    m.importCopy.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishCopy = resolve;
        }),
    );

    const polls = [
      { bytes: 0, of: 0 }, // before Swift initializes Job.of
      { bytes: 300, of: 1000 },
      { bytes: 700, of: 1000 },
      { bytes: 0, of: 0 }, // Swift cleared finished job: must NOT reset sent to 0
    ];
    m.importProgress.mockImplementation(async () => polls.shift() ?? { bytes: 0, of: 0 });
    m.uploadFile.mockImplementation(
      async (_lib: string, _f: File, onProgress: (sent: number, inPlace?: boolean, thumb?: string) => void) => {
        onProgress(0, true);
        onProgress(400, true, "data:image/jpeg;base64,INDEX");
        return { assetId: "ast_1" };
      },
    );

    addImports([file], {
      libraryId: "lib_1",
      mac: true,
      cost: false,
      paths: new Map([[file, "/Volumes/SD/DJI_0001.MP4"]]),
      copies: new Map([[file, "/Volumes/Media/Imports/DJI_0001.MP4"]]),
    });

    // Wait for copyFirst to start
    await vi.waitFor(() => expect(useImportQueue.getState().items[0]?.status).toBe("copying"));

    // Tick 1: { bytes: 0, of: 0 } ignored -> stays 0
    await vi.advanceTimersByTimeAsync(120);
    expect(useImportQueue.getState().items[0]!.sent).toBe(0);

    // Tick 2: 300 / 1000
    await vi.advanceTimersByTimeAsync(120);
    expect(useImportQueue.getState().items[0]!.sent).toBe(300);

    // Tick 3: 700 / 1000
    await vi.advanceTimersByTimeAsync(120);
    expect(useImportQueue.getState().items[0]!.sent).toBe(700);

    // Tick 4: { bytes: 0, of: 0 } ignored -> stays 700, never rewinds!
    await vi.advanceTimersByTimeAsync(120);
    expect(useImportQueue.getState().items[0]!.sent).toBe(700);

    // Copy finishes -> proceeds to uploadFile with real in-place progress + thumb -> added
    finishCopy({ copied: [{ from: "/Volumes/SD/DJI_0001.MP4", to: "/Volumes/Media/Imports/DJI_0001.MP4" }], failed: [] });
    await vi.waitFor(() => expect(useImportQueue.getState().items[0]?.status).toBe("added"));
    expect(useImportQueue.getState().items[0]!.thumb).toBe("data:image/jpeg;base64,INDEX");
    expect(useImportQueue.getState().items[0]!.sent).toBe(1000);
  });

  it("ignores stale copy progress polls from a cancelled run after an immediate retry", async () => {
    vi.useFakeTimers();
    const file = new File([new Uint8Array(1000)], "DJI_0002.MP4", { type: "video/mp4" });
    const copies: { id: string; resolve: (r: { copied: { from: string; to: string }[]; failed: [] }) => void }[] = [];
    m.importCopy.mockImplementation(
      (id: string) =>
        new Promise((resolve) => {
          copies.push({ id, resolve });
        }),
    );

    let resolveStalePoll!: (p: { bytes: number; of: number }) => void;
    let pollCalls = 0;
    m.importProgress.mockImplementation(() => {
      pollCalls += 1;
      if (pollCalls === 1) return Promise.resolve({ bytes: 600, of: 1000 });
      if (pollCalls === 2) return new Promise((resolve) => { resolveStalePoll = resolve; });
      return Promise.resolve({ bytes: 0, of: 0 });
    });
    m.uploadFile.mockResolvedValue({ assetId: "ast_retry" });

    addImports([file], {
      libraryId: "lib_1",
      mac: true,
      cost: false,
      paths: new Map([[file, "/Volumes/SD/DJI_0002.MP4"]]),
      copies: new Map([[file, "/Volumes/Media/Imports/DJI_0002.MP4"]]),
    });

    await vi.waitFor(() => expect(useImportQueue.getState().items[0]?.status).toBe("copying"));
    const key = useImportQueue.getState().items[0]!.key;

    // First poll advances sent to 600
    await vi.advanceTimersByTimeAsync(120);
    expect(useImportQueue.getState().items[0]!.sent).toBe(600);

    // Second poll starts and stays in-flight
    await vi.advanceTimersByTimeAsync(120);
    expect(pollCalls).toBe(2);

    // Cancel and immediately retry while first copy + its poll are still pending
    cancelImports([key]);
    retryImport(key);
    await vi.waitFor(() => expect(copies).toHaveLength(2));
    expect(copies[0]!.id).not.toBe(copies[1]!.id);
    expect(useImportQueue.getState().items[0]!.status).toBe("copying");
    expect(useImportQueue.getState().items[0]!.sent).toBe(0);

    // Stale poll from cancelled run finally resolves with 900 -> must NOT overwrite retried copy's 0
    resolveStalePoll({ bytes: 900, of: 1000 });
    await Promise.resolve();
    await Promise.resolve();
    expect(useImportQueue.getState().items[0]!.sent).toBe(0);

    // Cleanly settle both pending copies
    copies[0]!.resolve({ copied: [], failed: [] });
    copies[1]!.resolve({ copied: [{ from: "/Volumes/SD/DJI_0002.MP4", to: "/Volumes/Media/Imports/DJI_0002.MP4" }], failed: [] });
    await vi.waitFor(() => expect(useImportQueue.getState().items[0]?.status).toBe("added"));
  });

  it("preserves local drop previews in drop-thumbs across back-to-back batches even with no card mounted yet", async () => {
    const f1 = new File([new Uint8Array(100)], "batch1.mp4", { type: "video/mp4" });
    const f2 = new File([new Uint8Array(100)], "batch2.mp4", { type: "video/mp4" });
    m.uploadFile
      .mockImplementationOnce(async (_lib: string, _f: File, onProgress: (sent: number, inPlace?: boolean, thumb?: string) => void) => {
        onProgress(50, true, "data:image/jpeg;base64,BATCH1");
        return { assetId: "ast_batch1", versionId: "v_batch1" };
      })
      .mockResolvedValueOnce({ assetId: "ast_batch2" });

    addImports([f1], { libraryId: "lib_1", mac: true, here: true, cost: false, paths: new Map([[f1, "/Volumes/SD/batch1.mp4"]]) });
    await vi.waitFor(() => expect(useImportQueue.getState().items[0]?.status).toBe("added"));

    // Starting batch 2 prunes batch 1's finished item from the import queue
    addImports([f2], { libraryId: "lib_1", mac: true, here: true, cost: false, paths: new Map([[f2, "/Volumes/SD/batch2.mp4"]]) });
    await vi.waitFor(() => expect(useImportQueue.getState().items.some((x) => x.assetId === "ast_batch2")).toBe(true));

    expect(useImportQueue.getState().items.some((x) => x.assetId === "ast_batch1")).toBe(false);
    expect(getDropPreview("v_batch1")?.thumb).toBe("data:image/jpeg;base64,BATCH1");
  });

  it("skips browser thumbnail decoding for clips already actively indexing in place", async () => {
    const file = new File([new Uint8Array(100)], "inplace.mp4", { type: "video/mp4" });
    let finishUpload!: (r: { assetId: string }) => void;
    m.uploadFile.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishUpload = resolve;
        }),
    );

    addImports([file], { libraryId: "lib_1", mac: true, here: true, cost: false, paths: new Map([[file, "/Volumes/SD/inplace.mp4"]]) });
    await vi.waitFor(() => expect(useImportQueue.getState().items[0]?.status).toBe("uploading"));
    // Flush microtasks so pictures() completes its loop
    await Promise.resolve();
    await Promise.resolve();
    expect(m.thumbOf).not.toHaveBeenCalled();

    finishUpload({ assetId: "ast_inplace" });
    await vi.waitFor(() => expect(useImportQueue.getState().items[0]?.status).toBe("added"));
  });
});
