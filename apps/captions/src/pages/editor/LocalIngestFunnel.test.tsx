// @vitest-environment happy-dom
import { act, type MutableRefObject } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LibrarySummary } from "@contracts/library";
import type { NleControl } from "@/components/nle/NleEditor";
import { resetImportQueue, useImportQueue } from "@/lib/import-queue";
import type { LocalEntry } from "@/lib/nle/local-media";
import { withKeys, type NleTimeline } from "@/lib/nle/model";
import { ingestProcessing, type PreparedIngest } from "./DraftFiles";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  confirmResult: true,
  confirmCalls: [] as Array<{ title: string }>,
  assets: new Map<string, { id: string; versionId: string; state: string }>(),
  clipSources: new Map<string, { source: Record<string, unknown>; sound: boolean }>(),
  pickCopyFolder: vi.fn(async () => null as { path: string; existed: boolean } | { error: string } | null),
  releaseCopyFolder: vi.fn(),
}));

vi.mock("@/lib/dialogs", () => ({
  confirmDialog: async (o: { title: string }) => {
    mocks.confirmCalls.push({ title: o.title });
    return mocks.confirmResult;
  },
}));

vi.mock("@/lib/library", async (orig) => ({
  ...(await orig<typeof import("@/lib/library")>()),
  getAsset: async (_lib: string, assetId: string) => mocks.assets.get(assetId) ?? null,
}));

vi.mock("@/lib/editor", async (orig) => ({
  ...(await orig<typeof import("@/lib/editor")>()),
  clipSource: async (_edit: string, clip: string) => {
    const found = mocks.clipSources.get(clip);
    if (!found) throw new Error(`Missing clip ${clip}`);
    return found;
  },
}));

vi.mock("@/pages/library/Import", async (orig) => ({
  ...(await orig<typeof import("@/pages/library/Import")>()),
  pickCopyFolder: mocks.pickCopyFolder,
  releaseCopyFolder: mocks.releaseCopyFolder,
}));

const { LocalIngestFunnel } = await import("./LocalIngestFunnel");

const flush = () => act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); });

const makeTimeline = (): NleTimeline =>
  withKeys({
    timeline: { name: "Test v1", fps: 30, width: 1920, height: 1080 },
    sources: {
      local_v1: { versionId: "local_v1", name: "Interview", path: "Interview.mkv", fps: 30, tc: 0, dur: 300, w: 1920, h: 1080, local: true, localSize: 20_000_000, mediaKind: "video" },
      local_img1: { versionId: "local_img1", name: "Slide", path: "Slide.png", fps: 30, tc: 0, dur: 0, w: 1920, h: 1080, local: true, localSize: 500_000, mediaKind: "image" },
      local_unused: { versionId: "local_unused", name: "B-roll extra", path: "B-roll extra.mp4", fps: 30, tc: 0, dur: 150, w: 1920, h: 1080, local: true, localSize: 5_000_000, mediaKind: "video" },
    },
    tracks: {
      V1: {
        items: [
          { src: "local_v1", in: 30, len: 90, rec: 0, link: "l1" },
          { src: "local_img1", in: 0, len: 150, rec: 90 },
        ],
      },
      A1: {
        items: [{ src: "local_v1", in: 30, len: 90, rec: 0, link: "l1" }],
      },
    },
    markers: [],
  } as unknown as NleTimeline);

const library: LibrarySummary = {
  id: "lib_1",
  workspaceId: "ws_1",
  name: "Studio Library",
  storageKind: "local",
  settings: { blurFaces: true, upload: "all", proxy: false },
  mayKeepAsFilmed: true,
} as unknown as LibrarySummary;

const makeControl = (tl: NleTimeline, saveImpl?: () => Promise<boolean>) => {
  let current = tl;
  const save = vi.fn(saveImpl ?? (async () => true));
  const control: MutableRefObject<NleControl | null> = {
    current: {
      put: () => {},
      dropAt: () => 0,
      source: () => {},
      addSources: () => {},
      transform: (fn) => {
        current = fn(current);
      },
      getTimeline: () => current,
      revealPool: () => {},
      save,
    },
  };
  return { control, save, getCurrent: () => current };
};

const buttonByText = (text: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === text);

beforeEach(() => {
  resetImportQueue();
  mocks.confirmResult = true;
  mocks.confirmCalls.length = 0;
  mocks.assets.clear();
  mocks.clipSources.clear();
  document.body.innerHTML = "";
});

afterEach(() => {
  resetImportQueue();
  document.body.innerHTML = "";
});

describe("LocalIngestFunnel", () => {
  it("guides user through Select -> Setup -> Process & update, re-attaches missing file, prunes unused, saves, and completes export", async () => {
    const tl = makeTimeline();
    const { control, save, getCurrent } = makeControl(tl);
    const fVideo = new File(["video"], "Interview.mkv", { type: "video/x-matroska" });
    const fSlide = new File(["png"], "Slide.png", { type: "image/png" });
    const fUnused = new File(["unused"], "B-roll extra.mp4", { type: "video/mp4" });

    const entries = new Map<string, LocalEntry>([
      ["local_v1", { key: "local_v1", fingerprint: "fp1", file: fVideo, name: "Interview", fileName: "Interview.mkv", size: 20_000_000, mediaKind: "video", playable: false, seconds: 10, fps: 30, w: 1920, h: 1080, sound: true }],
      // Reloaded tab: local_img1 has no File in memory yet
      ["local_img1", { key: "local_img1", fingerprint: "fp2", file: undefined, name: "Slide", fileName: "Slide.png", size: 500_000, mediaKind: "image", playable: true, seconds: 5, fps: 30, w: 1920, h: 1080, sound: false }],
      ["local_unused", { key: "local_unused", fingerprint: "fp3", file: fUnused, name: "B-roll extra", fileName: "B-roll extra.mp4", size: 5_000_000, mediaKind: "video", playable: true, seconds: 5, fps: 30, w: 1920, h: 1080, sound: true }],
    ]);

    const reattachFile = vi.fn(async (key: string, file: File) => {
      const prev = entries.get(key)!;
      const next = { ...prev, file };
      entries.set(key, next);
      return next;
    });
    const prepareIngest = vi.fn(async (): Promise<PreparedIngest> => ({
      look: { from: "mac", paths: new Map([[fVideo, "/Desktop/Interview.mkv"]]) },
      outside: { files: [fVideo], rows: ["/Media"], readGiven: true, count: 1 },
      start: { blur: true, proxy: true },
      libraryStart: { blur: true, proxy: false },
      blurOffered: true,
      proxyOffered: true,
      refusedReason: null,
    }));
    const queueIngest = vi.fn(async (chosen: LocalEntry[]) => {
      const map = new Map<string, number>();
      chosen.forEach((e, idx) => {
        const qKey = 100 + idx;
        map.set(e.key, qKey);
        useImportQueue.setState((s) => ({
          items: [...s.items, { key: qKey, libraryId: "lib_1", mac: false, file: e.file!, sent: 0, status: "uploading", inPlace: false }],
        }));
      });
      return map;
    });

    mocks.assets.set("ast_v1", { id: "ast_v1", versionId: "ver_v1", state: "ready" });
    mocks.assets.set("ast_img1", { id: "ast_img1", versionId: "ver_img1", state: "ready" });
    mocks.clipSources.set("ver_v1", {
      source: { versionId: "ver_v1", name: "Interview", fps: 30, tc: 0, dur: 300, w: 1920, h: 1080, mediaKind: "video" },
      sound: true,
    });
    mocks.clipSources.set("ver_img1", {
      source: { versionId: "ver_img1", name: "Slide", fps: 30, tc: 0, dur: 0, w: 1920, h: 1080, mediaKind: "image" },
      sound: false,
    });

    const onRelinkedVersions = vi.fn();
    const onClose = vi.fn();
    const onComplete = vi.fn();

    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => {
      root.render(
        <MemoryRouter>
          <LocalIngestFunnel
            open
            reason="export"
            editId="e1"
            timeline={tl}
            library={library}
            control={control}
            getLocalEntry={(k) => entries.get(k)}
            reattachFile={reattachFile}
            prepareIngest={prepareIngest}
            queueIngest={queueIngest}
            retryIngestKey={() => {}}
            onRelinkedVersions={onRelinkedVersions}
            onClose={onClose}
            onComplete={onComplete}
          />
        </MemoryRouter>,
      );
    });
    await flush();

    // Step 1: shows export notice, used vs unused split, Needs proxy pill, and disabled Continue because Slide needs re-attaching
    expect(document.body.textContent).toContain("Exporting the timeline needs every clip on this timeline");
    expect(document.body.textContent).toContain("Used in this timeline (2)");
    expect(document.body.textContent).toContain("Unused dropped files (1)");
    expect(document.body.textContent).toContain("Needs proxy");
    expect(buttonByText("Continue")!.disabled).toBe(true);

    // Click Attach file on Slide and supply the file via the hidden input
    await act(async () => buttonByText("Attach file")!.click());
    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    await act(async () => {
      Object.defineProperty(fileInput, "files", { value: [fSlide], configurable: true });
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush();
    expect(reattachFile).toHaveBeenCalledWith("local_img1", fSlide);
    expect(buttonByText("Continue")!.disabled).toBe(false);

    // Unchecking a used clip during export disables Continue
    const usedCb = document.getElementById("ingest-file-local_v1")!;
    await act(async () => usedCb.click());
    await flush();
    expect(buttonByText("Continue")!.disabled).toBe(true);
    await act(async () => usedCb.click());
    await flush();
    expect(buttonByText("Continue")!.disabled).toBe(false);

    // Advance to Step 2
    await act(async () => buttonByText("Continue")!.click());
    await flush();
    expect(prepareIngest).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain("Studio Library");
    expect(document.body.textContent).toContain("Copy to Media Library");
    expect(document.body.textContent).toContain("Use where they are");

    // Save checkbox is locked ON when reason === "export"
    const saveCb = document.getElementById("funnel-save-after") as HTMLButtonElement;
    expect(saveCb.disabled).toBe(true);

    // Untick Blur faces -> starts processing directly without a second confirmation
    const blurCb = document.getElementById("funnel-blur")!;
    await act(async () => blurCb.click());
    await flush();

    vi.useFakeTimers();
    try {
      await act(async () => buttonByText("Start processing")!.click());
      await flush();
      expect(mocks.confirmCalls).toEqual([]);
      expect(queueIngest).toHaveBeenCalledWith(
        expect.arrayContaining([expect.objectContaining({ key: "local_v1" }), expect.objectContaining({ key: "local_img1" })]),
        expect.anything(),
        { blur: false, proxy: true, copy: true },
      );

      // Step 3: complete both imports in the queue
      act(() => {
        useImportQueue.setState({
          items: [
            { key: 100, libraryId: "lib_1", mac: false, file: fVideo, sent: 20_000_000, status: "added", inPlace: false, assetId: "ast_v1" },
            { key: 101, libraryId: "lib_1", mac: false, file: fSlide, sent: 500_000, status: "added", inPlace: false, assetId: "ast_img1" },
          ],
        });
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1100);
      });
      await flush();
    } finally {
      vi.useRealTimers();
    }

    // Verify updated timeline: both local clips replaced, unused pruned, registry entries preserved for Undo, saved, and onComplete fired
    const finalTl = getCurrent();
    expect(Object.keys(finalTl.sources).sort()).toEqual(["ver_img1", "ver_v1"]);
    expect(finalTl.tracks.V1.items.map((i) => i.src)).toEqual(["ver_v1", "ver_img1"]);
    expect(finalTl.tracks.A1.items.map((i) => i.src)).toEqual(["ver_v1"]);
    expect(onRelinkedVersions).toHaveBeenCalledWith(["ver_v1"]);
    expect(onRelinkedVersions).toHaveBeenCalledWith(["ver_img1"]);
    expect(save).toHaveBeenCalledTimes(1);
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain("Processed 2 clips into Studio Library and updated this timeline.");

    act(() => root.unmount());
  });

  it("supports Retry on a failed upload in Step 3 and completes updating once retry succeeds", async () => {
    const tl = withKeys({
      timeline: { name: "Retry v1", fps: 30, width: 1920, height: 1080 },
      sources: {
        local_v1: { versionId: "local_v1", name: "Clip A", path: "Clip A.mp4", fps: 30, tc: 0, dur: 150, w: 1920, h: 1080, local: true, localSize: 1000, mediaKind: "video" },
      },
      tracks: { V1: { items: [{ src: "local_v1", in: 0, len: 90, rec: 0 }] }, A1: { items: [] } },
      markers: [],
    } as unknown as NleTimeline);
    const { control, save, getCurrent } = makeControl(tl);
    const fVideo = new File(["video"], "Clip A.mp4", { type: "video/mp4" });
    const entry: LocalEntry = { key: "local_v1", fingerprint: "fp1", file: fVideo, name: "Clip A", fileName: "Clip A.mp4", size: 1000, mediaKind: "video", playable: true, seconds: 5, fps: 30, w: 1920, h: 1080, sound: true };

    mocks.assets.set("ast_retry", { id: "ast_retry", versionId: "ver_retry", state: "ready" });
    mocks.clipSources.set("ver_retry", {
      source: { versionId: "ver_retry", name: "Clip A", fps: 30, tc: 0, dur: 150, w: 1920, h: 1080, mediaKind: "video" },
      sound: true,
    });

    const retryIngestKey = vi.fn((qKey: number) => {
      useImportQueue.setState((s) => ({
        items: s.items.map((u) => (u.key === qKey ? { ...u, status: "added" as const, error: undefined, assetId: "ast_retry" } : u)),
      }));
    });

    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => {
      root.render(
        <MemoryRouter>
          <LocalIngestFunnel
            open
            reason="manual"
            editId="e1"
            timeline={tl}
            library={{ ...library, settings: { ...library.settings, blurFaces: false, proxy: false } }}
            control={control}
            getLocalEntry={() => entry}
            reattachFile={async () => entry}
            prepareIngest={async () => ({
              look: { from: "browser" },
              outside: { files: [], rows: [], readGiven: false, count: 0 },
              start: { blur: false, proxy: false },
              libraryStart: { blur: false, proxy: false },
              blurOffered: false,
              proxyOffered: true,
              refusedReason: null,
            })}
            queueIngest={async () => {
              useImportQueue.setState({
                items: [{ key: 55, libraryId: "lib_1", mac: false, file: fVideo, sent: 0, status: "failed", error: "Network reset", inPlace: false }],
              });
              return new Map([["local_v1", 55]]);
            }}
            retryIngestKey={retryIngestKey}
            onRelinkedVersions={() => {}}
            onClose={() => {}}
          />
        </MemoryRouter>,
      );
    });
    await flush();

    await act(async () => buttonByText("Continue")!.click());
    await flush();
    await act(async () => buttonByText("Start processing")!.click());
    await flush();

    expect(document.body.textContent).toContain("Could not process file");
    const retryBtn = buttonByText("Retry")!;
    expect(retryBtn).toBeTruthy();

    await act(async () => retryBtn.click());
    await flush();

    expect(retryIngestKey).toHaveBeenCalledWith(55);
    expect(getCurrent().tracks.V1.items[0]!.src).toBe("ver_retry");
    expect(save).toHaveBeenCalledTimes(1);

    act(() => root.unmount());
  });

  it("shows save error and skips onComplete when save() returns false, then succeeds on Retry", async () => {
    const tl = withKeys({
      timeline: { name: "SaveFail v1", fps: 30, width: 1920, height: 1080 },
      sources: {
        local_v1: { versionId: "local_v1", name: "Clip A", path: "Clip A.mp4", fps: 30, tc: 0, dur: 150, w: 1920, h: 1080, local: true, localSize: 1000, mediaKind: "video" },
      },
      tracks: { V1: { items: [{ src: "local_v1", in: 0, len: 90, rec: 0 }] }, A1: { items: [] } },
      markers: [],
    } as unknown as NleTimeline);
    let saveShouldSucceed = false;
    const { control, save } = makeControl(tl, async () => saveShouldSucceed);
    const fVideo = new File(["video"], "Clip A.mp4", { type: "video/mp4" });
    const entry: LocalEntry = { key: "local_v1", fingerprint: "fp1", file: fVideo, name: "Clip A", fileName: "Clip A.mp4", size: 1000, mediaKind: "video", playable: true, seconds: 5, fps: 30, w: 1920, h: 1080, sound: true };

    mocks.assets.set("ast_sf", { id: "ast_sf", versionId: "ver_sf", state: "ready" });
    mocks.clipSources.set("ver_sf", {
      source: { versionId: "ver_sf", name: "Clip A", fps: 30, tc: 0, dur: 150, w: 1920, h: 1080, mediaKind: "video" },
      sound: true,
    });
    const onComplete = vi.fn();

    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => {
      root.render(
        <MemoryRouter>
          <LocalIngestFunnel
            open
            reason="export"
            editId="e1"
            timeline={tl}
            library={{ ...library, settings: { ...library.settings, blurFaces: false, proxy: false } }}
            control={control}
            getLocalEntry={() => entry}
            reattachFile={async () => entry}
            prepareIngest={async () => ({
              look: { from: "browser" },
              outside: { files: [], rows: [], readGiven: false, count: 0 },
              start: { blur: false, proxy: false },
              libraryStart: { blur: false, proxy: false },
              blurOffered: false,
              proxyOffered: true,
              refusedReason: null,
            })}
            queueIngest={async () => {
              useImportQueue.setState({
                items: [{ key: 77, libraryId: "lib_1", mac: false, file: fVideo, sent: 1000, status: "added", inPlace: false, assetId: "ast_sf" }],
              });
              return new Map([["local_v1", 77]]);
            }}
            retryIngestKey={() => {}}
            onRelinkedVersions={() => {}}
            onClose={() => {}}
            onComplete={onComplete}
          />
        </MemoryRouter>,
      );
    });
    await flush();

    await act(async () => buttonByText("Continue")!.click());
    await flush();
    await act(async () => buttonByText("Start processing")!.click());
    await flush();

    expect(save).toHaveBeenCalledTimes(1);
    expect(onComplete).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Could not save timeline. Try again.");

    saveShouldSucceed = true;
    await act(async () => buttonByText("Retry")!.click());
    await flush();
    expect(save).toHaveBeenCalledTimes(2);
    expect(onComplete).toHaveBeenCalledTimes(1);

    act(() => root.unmount());
  });

  it("retries metadata fetch directly without re-queuing upload when versionId already landed", async () => {
    const tl = withKeys({
      timeline: { name: "MetaFail v1", fps: 30, width: 1920, height: 1080 },
      sources: {
        local_v1: { versionId: "local_v1", name: "Clip A", path: "Clip A.mp4", fps: 30, tc: 0, dur: 150, w: 1920, h: 1080, local: true, localSize: 1000, mediaKind: "video" },
      },
      tracks: { V1: { items: [{ src: "local_v1", in: 0, len: 90, rec: 0 }] }, A1: { items: [] } },
      markers: [],
    } as unknown as NleTimeline);
    const { control, getCurrent } = makeControl(tl);
    const fVideo = new File(["video"], "Clip A.mp4", { type: "video/mp4" });
    const entry: LocalEntry = { key: "local_v1", fingerprint: "fp1", file: fVideo, name: "Clip A", fileName: "Clip A.mp4", size: 1000, mediaKind: "video", playable: true, seconds: 5, fps: 30, w: 1920, h: 1080, sound: true };

    mocks.assets.set("ast_mf", { id: "ast_mf", versionId: "ver_mf", state: "ready" });
    // Intentionally omit ver_mf from clipSources on first attempt so dropOf fails
    const retryIngestKey = vi.fn();

    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => {
      root.render(
        <MemoryRouter>
          <LocalIngestFunnel
            open
            reason="manual"
            editId="e1"
            timeline={tl}
            library={{ ...library, settings: { ...library.settings, blurFaces: false, proxy: false } }}
            control={control}
            getLocalEntry={() => entry}
            reattachFile={async () => entry}
            prepareIngest={async () => ({
              look: { from: "browser" },
              outside: { files: [], rows: [], readGiven: false, count: 0 },
              start: { blur: false, proxy: false },
              libraryStart: { blur: false, proxy: false },
              blurOffered: false,
              proxyOffered: true,
              refusedReason: null,
            })}
            queueIngest={async () => {
              useImportQueue.setState({
                items: [{ key: 88, libraryId: "lib_1", mac: false, file: fVideo, sent: 1000, status: "added", inPlace: false, assetId: "ast_mf" }],
              });
              return new Map([["local_v1", 88]]);
            }}
            retryIngestKey={retryIngestKey}
            onRelinkedVersions={() => {}}
            onClose={() => {}}
          />
        </MemoryRouter>,
      );
    });
    await flush();

    await act(async () => buttonByText("Continue")!.click());
    await flush();
    await act(async () => buttonByText("Start processing")!.click());
    await flush();

    expect(document.body.textContent).toContain("Could not process file");
    // Now make clipSource succeed and click Retry
    mocks.clipSources.set("ver_mf", {
      source: { versionId: "ver_mf", name: "Clip A", fps: 30, tc: 0, dur: 150, w: 1920, h: 1080, mediaKind: "video" },
      sound: true,
    });
    await act(async () => buttonByText("Retry")!.click());
    await flush();

    expect(retryIngestKey).not.toHaveBeenCalled();
    expect(getCurrent().tracks.V1.items[0]!.src).toBe("ver_mf");

    act(() => root.unmount());
  });

  it("saves before completing when pruning unused local clips on export", async () => {
    const tl = withKeys({
      timeline: { name: "Prune v1", fps: 30, width: 1920, height: 1080 },
      sources: {
        ver_a: { versionId: "ver_a", name: "Existing", path: "Existing.mp4", fps: 30, tc: 0, dur: 150, w: 1920, h: 1080 },
        local_unused: { versionId: "local_unused", name: "Extra", path: "Extra.mp4", fps: 30, tc: 0, dur: 150, w: 1920, h: 1080, local: true, localSize: 1000, mediaKind: "video" },
      },
      tracks: { V1: { items: [{ src: "ver_a", in: 0, len: 90, rec: 0 }] }, A1: { items: [] } },
      markers: [],
    } as unknown as NleTimeline);
    let saveOk = false;
    const { control, save, getCurrent } = makeControl(tl, async () => saveOk);
    const onComplete = vi.fn();
    const onClose = vi.fn();

    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => {
      root.render(
        <MemoryRouter>
          <LocalIngestFunnel
            open
            reason="export"
            editId="e1"
            timeline={tl}
            library={library}
            control={control}
            getLocalEntry={() => undefined}
            reattachFile={async () => null}
            prepareIngest={async () => { throw new Error("should not prepare"); }}
            queueIngest={async () => null}
            retryIngestKey={() => {}}
            onRelinkedVersions={() => {}}
            onClose={onClose}
            onComplete={onComplete}
          />
        </MemoryRouter>,
      );
    });
    await flush();

    // Uncheck the unused file so Remove unused is active
    await act(async () => document.getElementById("ingest-file-local_unused")!.click());
    await flush();
    await act(async () => buttonByText("Remove unused")!.click());
    await flush();

    expect(getCurrent().sources.local_unused).toBeUndefined();
    expect(save).toHaveBeenCalledTimes(1);
    expect(onComplete).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Could not save timeline. Try again.");

    saveOk = true;
    await act(async () => buttonByText("Remove unused")!.click());
    await flush();
    expect(save).toHaveBeenCalledTimes(2);
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);

    act(() => root.unmount());
  });

  it("shows refusal alert and disables Start processing when upload is off or library is missing", async () => {
    const tl = makeTimeline();
    const { control } = makeControl(tl);
    const fVideo = new File(["v"], "Interview.mkv", { type: "video/x-matroska" });
    const fSlide = new File(["s"], "Slide.png", { type: "image/png" });
    const entries = new Map<string, LocalEntry>([
      ["local_v1", { key: "local_v1", fingerprint: "fp1", file: fVideo, name: "Interview", fileName: "Interview.mkv", size: 100, mediaKind: "video", playable: true, seconds: 5, fps: 30, w: 1920, h: 1080, sound: true }],
      ["local_img1", { key: "local_img1", fingerprint: "fp2", file: fSlide, name: "Slide", fileName: "Slide.png", size: 100, mediaKind: "image", playable: true, seconds: 5, fps: 30, w: 1920, h: 1080, sound: false }],
    ]);

    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => {
      root.render(
        <MemoryRouter>
          <LocalIngestFunnel
            open
            reason="manual"
            editId="e1"
            timeline={tl}
            library={null}
            control={control}
            getLocalEntry={(k) => entries.get(k)}
            reattachFile={async () => null}
            prepareIngest={async () => ({
              look: { from: "browser" },
              outside: { files: [], rows: [], readGiven: false, count: 0 },
              start: { blur: false, proxy: false },
              libraryStart: { blur: false, proxy: false },
              blurOffered: false,
              proxyOffered: true,
              refusedReason: "Needs a Media Library before processing files.",
            })}
            queueIngest={async () => null}
            retryIngestKey={() => {}}
            onRelinkedVersions={() => {}}
            onClose={() => {}}
          />
        </MemoryRouter>,
      );
    });
    await flush();

    await act(async () => buttonByText("Continue")!.click());
    await flush();

    expect(document.body.textContent).toContain("Needs a Media Library before processing files.");
    expect(buttonByText("Start processing")!.disabled).toBe(true);

    act(() => root.unmount());
  });

  it("stops relinking and auto-saving when Cancel is clicked after upload enters Media Library processing, and allows Retry", async () => {
    const tl = withKeys({
      timeline: { name: "Cancel v1", fps: 30, width: 1920, height: 1080 },
      sources: {
        local_v1: { versionId: "local_v1", name: "Clip A", path: "Clip A.mp4", fps: 30, tc: 0, dur: 150, w: 1920, h: 1080, local: true, localSize: 1000, mediaKind: "video" },
      },
      tracks: { V1: { items: [{ src: "local_v1", in: 0, len: 90, rec: 0 }] }, A1: { items: [] } },
      markers: [],
    } as unknown as NleTimeline);
    const { control, save, getCurrent } = makeControl(tl);
    const fVideo = new File(["video"], "Clip A.mp4", { type: "video/mp4" });
    const entry: LocalEntry = { key: "local_v1", fingerprint: "fp1", file: fVideo, name: "Clip A", fileName: "Clip A.mp4", size: 1000, mediaKind: "video", playable: true, seconds: 5, fps: 30, w: 1920, h: 1080, sound: true };

    // Asset starts processing in the library (no versionId yet)
    mocks.assets.set("ast_cancel", { id: "ast_cancel", versionId: "", state: "processing" });
    mocks.clipSources.set("ver_cancel", {
      source: { versionId: "ver_cancel", name: "Clip A", fps: 30, tc: 0, dur: 150, w: 1920, h: 1080, mediaKind: "video" },
      sound: true,
    });
    const onComplete = vi.fn();

    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => {
      root.render(
        <MemoryRouter>
          <LocalIngestFunnel
            open
            reason="export"
            editId="e1"
            timeline={tl}
            library={{ ...library, settings: { ...library.settings, blurFaces: false, proxy: false } }}
            control={control}
            getLocalEntry={() => entry}
            reattachFile={async () => entry}
            prepareIngest={async () => ({
              look: { from: "browser" },
              outside: { files: [], rows: [], readGiven: false, count: 0 },
              start: { blur: false, proxy: false },
              libraryStart: { blur: false, proxy: false },
              blurOffered: false,
              proxyOffered: true,
              refusedReason: null,
            })}
            queueIngest={async () => {
              useImportQueue.setState({
                items: [{ key: 91, libraryId: "lib_1", mac: false, file: fVideo, sent: 1000, status: "added", inPlace: false, assetId: "ast_cancel" }],
              });
              return new Map([["local_v1", 91]]);
            }}
            retryIngestKey={() => {}}
            onRelinkedVersions={() => {}}
            onClose={() => {}}
            onComplete={onComplete}
          />
        </MemoryRouter>,
      );
    });
    await flush();

    await act(async () => buttonByText("Continue")!.click());
    await flush();

    vi.useFakeTimers();
    try {
      await act(async () => buttonByText("Start processing")!.click());
      await flush();

      // Clip is already "added" and polling Media Library; user clicks Cancel
      expect(document.body.textContent).toContain("Processing in Media Library…");
      await act(async () => buttonByText("Cancel")!.click());
      await flush();
      expect(document.body.textContent).toContain("Cancelled");

      // Media Library finishes processing after Cancel — timeline must NOT be relinked or saved
      mocks.assets.set("ast_cancel", { id: "ast_cancel", versionId: "ver_cancel", state: "ready" });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2500);
      });
      await flush();

      expect(getCurrent().tracks.V1.items[0]!.src).toBe("local_v1");
      expect(save).not.toHaveBeenCalled();
      expect(onComplete).not.toHaveBeenCalled();
      expect(document.body.textContent).toContain("Cancelled");

      // Clicking Retry resumes and finishes relinking, saving, and completing export
      await act(async () => buttonByText("Retry")!.click());
      await flush();
      expect(getCurrent().tracks.V1.items[0]!.src).toBe("ver_cancel");
      expect(save).toHaveBeenCalledTimes(1);
      expect(onComplete).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }

    act(() => root.unmount());
  });

  it("hides inapplicable Processing options in Step 2 (no Processing for audio, no Generate proxies for photos)", async () => {
    const tl = withKeys({
      timeline: { name: "Kinds v1", fps: 30, width: 1920, height: 1080 },
      sources: {
        local_a1: { versionId: "local_a1", name: "Voice", path: "voice.wav", fps: 30, tc: 0, dur: 150, w: 0, h: 0, local: true, localSize: 1000, mediaKind: "audio" },
      },
      tracks: { V1: { items: [] }, A1: { items: [{ src: "local_a1", in: 0, len: 90, rec: 0 }] } },
      markers: [],
    } as unknown as NleTimeline);
    const { control } = makeControl(tl);
    const fAudio = new File(["wav"], "voice.wav", { type: "audio/wav" });
    const entry: LocalEntry = { key: "local_a1", fingerprint: "fp1", file: fAudio, name: "Voice", fileName: "voice.wav", size: 1000, mediaKind: "audio", playable: true, seconds: 5, fps: 30, w: 0, h: 0, sound: true };

    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const render = (blurOffered: boolean, proxyOffered: boolean) =>
      act(async () => {
        root.render(
          <MemoryRouter>
            <LocalIngestFunnel
              open
              reason="manual"
              editId="e1"
              timeline={tl}
              library={library}
              control={control}
              getLocalEntry={() => entry}
              reattachFile={async () => entry}
              prepareIngest={async () => ({
                look: { from: "browser" },
                outside: { files: [], rows: [], readGiven: false, count: 0 },
                start: { blur: false, proxy: true },
                libraryStart: { blur: false, proxy: true },
                blurOffered,
                proxyOffered,
                refusedReason: null,
              })}
              queueIngest={async () => null}
              retryIngestKey={() => {}}
              onRelinkedVersions={() => {}}
              onClose={() => {}}
            />
          </MemoryRouter>,
        );
      });

    // Audio-only: neither Blur faces nor Generate proxies -> whole Processing group hidden
    await render(false, false);
    await flush();
    await act(async () => buttonByText("Continue")!.click());
    await flush();
    expect(document.querySelector('[role="group"][aria-label="Processing"]')).toBeNull();
    expect(document.getElementById("funnel-blur")).toBeNull();
    expect(document.getElementById("funnel-proxy")).toBeNull();

    // Photo-only: Blur faces shown, Generate proxies hidden
    await act(async () => buttonByText("Back")!.click());
    await flush();
    await render(true, false);
    await flush();
    await act(async () => buttonByText("Continue")!.click());
    await flush();
    expect(document.getElementById("funnel-blur")).not.toBeNull();
    expect(document.getElementById("funnel-proxy")).toBeNull();

    act(() => root.unmount());
  });

  it("ingestProcessing offers blur/proxy and forces needsProxy only for matching media kinds", () => {
    const audioOnly = ingestProcessing([{ fileName: "voice.aiff", playable: false }], library, true);
    expect(audioOnly.blurOffered).toBe(false);
    expect(audioOnly.proxyOffered).toBe(false);
    expect(audioOnly.start.proxy).toBe(false);

    const photoOnly = ingestProcessing([{ fileName: "scan.tiff", playable: false }], library, true);
    expect(photoOnly.blurOffered).toBe(true);
    expect(photoOnly.proxyOffered).toBe(false);
    expect(photoOnly.start.proxy).toBe(false);

    const unplayableVideo = ingestProcessing([{ fileName: "Interview.mkv", playable: false }], library, true);
    expect(unplayableVideo.blurOffered).toBe(true);
    expect(unplayableVideo.proxyOffered).toBe(true);
    expect(unplayableVideo.start.proxy).toBe(true);
  });

  it("shows copy destination folder, camera-card warning, and supports inline Choose folder in Step 2", async () => {
    const tl = withKeys({
      timeline: { name: "Card v1", fps: 30, width: 1920, height: 1080 },
      sources: {
        local_v1: { versionId: "local_v1", name: "CardClip", path: "C0001.MP4", fps: 30, tc: 0, dur: 150, w: 1920, h: 1080, local: true, localSize: 1000, mediaKind: "video" },
      },
      tracks: { V1: { items: [{ src: "local_v1", in: 0, len: 90, rec: 0 }] }, A1: { items: [] } },
      markers: [],
    } as unknown as NleTimeline);
    const { control } = makeControl(tl);
    const fVideo = new File(["video"], "C0001.MP4", { type: "video/mp4" });
    const entry: LocalEntry = { key: "local_v1", fingerprint: "fp1", file: fVideo, name: "CardClip", fileName: "C0001.MP4", size: 1000, mediaKind: "video", playable: true, seconds: 5, fps: 30, w: 1920, h: 1080, sound: true };

    (window as { webkit?: unknown }).webkit = { messageHandlers: { thisMac: { postMessage: vi.fn() } } };
    const queueIngest = vi.fn(async () => null);
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          <MemoryRouter>
            <LocalIngestFunnel
              open
              reason="manual"
              editId="e1"
              timeline={tl}
              library={{ ...library, settings: { ...library.settings, blurFaces: false, proxy: false } }}
              control={control}
              getLocalEntry={() => entry}
              reattachFile={async () => entry}
              prepareIngest={async () => ({
                look: { from: "mac", paths: new Map([[fVideo, "/Volumes/SD_CARD/DCIM/100MEDIA/C0001.MP4"]]) },
                outside: {
                  files: [fVideo],
                  rows: ["/Volumes/SSD/Media"],
                  readGiven: true,
                  count: 1,
                  copyFolder: "/Volumes/SSD/Media",
                  cameraCard: true,
                  outsidePaths: ["/Volumes/SD_CARD/DCIM/100MEDIA/C0001.MP4"],
                },
                start: { blur: false, proxy: false },
                libraryStart: { blur: false, proxy: false },
                blurOffered: false,
                proxyOffered: true,
                refusedReason: null,
              })}
              queueIngest={queueIngest}
              retryIngestKey={() => {}}
              onRelinkedVersions={() => {}}
              onClose={() => {}}
            />
          </MemoryRouter>,
        );
      });
      await flush();

      await act(async () => buttonByText("Continue")!.click());
      await flush();
      expect(document.body.textContent).toContain("Copied once into Media/Imports.");
      expect(document.body.textContent).toContain("Files on a camera card go offline when the card is ejected.");
      expect(buttonByText("Choose folder")).toBeUndefined();

      act(() => root.unmount());
    } finally {
      delete (window as { webkit?: unknown }).webkit;
    }
  });

  it("picks a copy folder inline in Step 2 when none is set and releases it on Cancel", async () => {
    mocks.pickCopyFolder.mockReset();
    mocks.releaseCopyFolder.mockReset();
    mocks.pickCopyFolder
      .mockResolvedValueOnce({ error: "Choose a different folder: that folder holds the files being imported." })
      .mockResolvedValueOnce({ path: "/Volumes/SSD/Chosen", existed: false });

    const tl = withKeys({
      timeline: { name: "Pick v1", fps: 30, width: 1920, height: 1080 },
      sources: {
        local_v1: { versionId: "local_v1", name: "CardClip", path: "C0001.MP4", fps: 30, tc: 0, dur: 150, w: 1920, h: 1080, local: true, localSize: 1000, mediaKind: "video" },
      },
      tracks: { V1: { items: [{ src: "local_v1", in: 0, len: 90, rec: 0 }] }, A1: { items: [] } },
      markers: [],
    } as unknown as NleTimeline);
    const { control } = makeControl(tl);
    const fVideo = new File(["video"], "C0001.MP4", { type: "video/mp4" });
    const entry: LocalEntry = { key: "local_v1", fingerprint: "fp1", file: fVideo, name: "CardClip", fileName: "C0001.MP4", size: 1000, mediaKind: "video", playable: true, seconds: 5, fps: 30, w: 1920, h: 1080, sound: true };
    const onClose = vi.fn();

    (window as { webkit?: unknown }).webkit = { messageHandlers: { thisMac: { postMessage: vi.fn() } } };
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          <MemoryRouter>
            <LocalIngestFunnel
              open
              reason="manual"
              editId="e1"
              timeline={tl}
              library={{ ...library, settings: { ...library.settings, blurFaces: false, proxy: false } }}
              control={control}
              getLocalEntry={() => entry}
              reattachFile={async () => entry}
              prepareIngest={async () => ({
                look: { from: "mac", paths: new Map([[fVideo, "/Volumes/SD_CARD/DCIM/100MEDIA/C0001.MP4"]]) },
                outside: {
                  files: [fVideo],
                  rows: [],
                  readGiven: true,
                  count: 1,
                  cameraCard: true,
                  outsidePaths: ["/Volumes/SD_CARD/DCIM/100MEDIA/C0001.MP4"],
                },
                start: { blur: false, proxy: false },
                libraryStart: { blur: false, proxy: false },
                blurOffered: false,
                proxyOffered: true,
                refusedReason: null,
              })}
              queueIngest={async () => null}
              retryIngestKey={() => {}}
              onRelinkedVersions={() => {}}
              onClose={onClose}
            />
          </MemoryRouter>,
        );
      });
      await flush();

      await act(async () => buttonByText("Continue")!.click());
      await flush();
      expect(document.body.textContent).toContain("Choose a Media folder to copy into.");
      await act(async () => buttonByText("Choose folder")!.click());
      await flush();
      expect(mocks.pickCopyFolder).toHaveBeenCalledWith(["/Volumes/SD_CARD/DCIM/100MEDIA/C0001.MP4"]);
      expect(document.body.textContent).toContain("Choose a different folder");

      await act(async () => buttonByText("Choose folder")!.click());
      await flush();
      expect(document.body.textContent).toContain("Copied once into Chosen/Imports.");
      expect(buttonByText("Change folder")).toBeTruthy();

      await act(async () => buttonByText("Cancel")!.click());
      await flush();
      expect(mocks.releaseCopyFolder).toHaveBeenCalledWith({ path: "/Volumes/SSD/Chosen", existed: false });
      expect(onClose).toHaveBeenCalledTimes(1);

      act(() => root.unmount());
    } finally {
      delete (window as { webkit?: unknown }).webkit;
    }
  });
});
