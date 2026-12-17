// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Piece } from "@contracts/library";
import { addPieceItem, createCollection, createPiece, getAsset, uploadFile, uploadFinal } from "@/lib/library";
import { getSessionFinals, listSessions, putFinal } from "@/lib/workshop";
import { FinalsUploadDialog } from "./FinalsUploadDialog";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/lib/library", async (real) => ({
  ...(await real<typeof import("@/lib/library")>()),
  uploadFile: vi.fn(),
  uploadFinal: vi.fn(),
  getAsset: vi.fn(),
  addPieceItem: vi.fn(),
  createPiece: vi.fn(),
  createCollection: vi.fn(),
}));

vi.mock("@/lib/workshop", async (real) => ({
  ...(await real<typeof import("@/lib/workshop")>()),
  listSessions: vi.fn(),
  getSessionFinals: vi.fn(),
  putFinal: vi.fn(),
}));

vi.mock("@/lib/thisMac", () => ({
  macImports: () => false,
  thisMacBridge: () => null,
}));

const samplePiece: Piece = {
  id: "pce_existing",
  label: "Holiday Promo",
  collectionId: "col_f",
  kind: "ad",
  createdBy: "owner",
  items: [],
};

let host: HTMLDivElement;
let activeRoot: ReturnType<typeof createRoot> | null = null;

beforeEach(() => {
  vi.clearAllMocks();
  host = document.body.appendChild(document.createElement("div"));
});

afterEach(() => {
  if (activeRoot) {
    act(() => activeRoot!.unmount());
    activeRoot = null;
  }
  host.remove();
});

const findButton = (text: string) =>
  [...document.querySelectorAll("button")].find((b) => b.textContent?.includes(text)) as HTMLButtonElement | undefined;

describe("FinalsUploadDialog", () => {
  it("uploads files to a Content Workshop project and lets the user pick which piece type", async () => {
    vi.mocked(listSessions).mockResolvedValue([
      { id: "s1", title: "Christmas Campaign", status: "draft", readOnly: false } as never,
      { id: "s2", title: "Shared Read-only", status: "draft", readOnly: true } as never,
    ]);
    vi.mocked(getSessionFinals).mockResolvedValue({
      libraryId: "lib_1",
      finalsId: "col_f",
      linked: false,
      pieces: [
        { id: "doc_reel", title: "Main Reel", kind: "reel", linked: false },
        { id: "doc_ad", title: "Gift Ad", kind: "ad", linked: false },
      ],
    } as never);
    vi.mocked(uploadFinal)
      .mockResolvedValueOnce({ assetId: "ast_1" })
      .mockResolvedValueOnce({ assetId: "ast_2" });
    vi.mocked(putFinal).mockResolvedValue({ ok: true, pieceId: "pce_linked" } as never);

    const onUploaded = vi.fn();
    const onClose = vi.fn();
    const onOpenPiece = vi.fn();
    const f2 = new File(["b"], "gift_v2.mp4", { type: "video/mp4" });
    const f1 = new File(["a"], "gift_v1.mp4", { type: "video/mp4" });

    activeRoot = createRoot(host);
    await act(async () =>
      activeRoot!.render(
        <FinalsUploadDialog
          libraryId="lib_1"
          finalsId="col_f"
          pieces={[samplePiece]}
          initialFiles={[f2, f1]}
          onClose={onClose}
          onUploaded={onUploaded}
          onOpenPiece={onOpenPiece}
        />,
      ),
    );
    await act(async () => void Promise.resolve());

    // Read-only sessions are filtered out
    const options = [...document.querySelectorAll('[role="option"]')];
    expect(options.map((o) => o.textContent)).toEqual([expect.stringContaining("Christmas Campaign")]);

    // Select the project -> loads piece types
    await act(async () => (options[0] as HTMLElement).click());
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const radios = [...document.querySelectorAll('[role="radio"]')];
    expect(radios.map((r) => r.textContent)).toEqual([
      expect.stringContaining("Main Reel"),
      expect.stringContaining("Gift Ad"),
    ]);

    // Pick "Gift Ad"
    await act(async () => (radios[1] as HTMLElement).click());

    // Upload 2 files (naturally sorted: gift_v1.mp4 then gift_v2.mp4)
    const uploadBtn = findButton("Upload 2 files")!;
    expect(uploadBtn.disabled).toBe(false);
    await act(async () => uploadBtn.click());
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(vi.mocked(uploadFinal).mock.calls.map((c) => c[1].name)).toEqual(["gift_v1.mp4", "gift_v2.mp4"]);
    expect(putFinal).toHaveBeenCalledWith("s1", "ast_1", { docId: "doc_ad", signal: expect.any(AbortSignal) });
    expect(putFinal).toHaveBeenCalledWith("s1", "ast_2", { docId: "doc_ad", signal: expect.any(AbortSignal) });
    expect(onUploaded).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain("Uploaded 2 of 2");

    // "Open piece" button surfaces the linked pieceId returned by putFinal
    const openPieceBtn = findButton("Open piece");
    expect(openPieceBtn).toBeDefined();
    await act(async () => openPieceBtn!.click());
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onOpenPiece).toHaveBeenCalledWith("pce_linked");
  });

  it("creates a new Finals piece with chosen type and uploads staged files into it", async () => {
    vi.mocked(listSessions).mockResolvedValue([]);
    vi.mocked(createPiece).mockResolvedValue({
      id: "pce_new",
      label: "Spring_v1",
      collectionId: "col_created",
      kind: "carousel",
      createdBy: "owner",
      items: [],
    });
    vi.mocked(uploadFile).mockResolvedValue({ assetId: "ast_s1" });
    vi.mocked(getAsset).mockResolvedValue({ versionId: "ver_s1" } as never);
    vi.mocked(addPieceItem).mockResolvedValue({
      id: "pce_new",
      label: "Spring_v1",
      collectionId: "col_created",
      kind: "carousel",
      createdBy: "owner",
      items: [{ id: "i1", label: null, position: 1, winner: true, versionId: "ver_s1", externalRef: null, postDescription: null, postings: [] }],
    });

    const onUploaded = vi.fn();
    const f1 = new File(["img"], "Spring_v1.png", { type: "image/png" });

    activeRoot = createRoot(host);
    await act(async () =>
      activeRoot!.render(
        <FinalsUploadDialog
          libraryId="lib_1"
          finalsId={null}
          pieces={[]}
          initialFiles={[f1]}
          onClose={() => {}}
          onUploaded={onUploaded}
        />,
      ),
    );
    await act(async () => void Promise.resolve());

    // The next available destination skips Existing piece when the library has none.
    const tabs = [...document.querySelectorAll<HTMLElement>('[role="tab"]')];
    expect(tabs.map((tab) => tab.textContent)).toEqual(["Project", "Existing piece", "New piece"]);
    await act(async () => {
      tabs[0]!.focus();
      tabs[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(tabs[2]!.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(tabs[2]);

    // Piece name is auto-filled from the first file stem
    const nameInput = document.querySelector('input[aria-label="New piece name"]') as HTMLInputElement;
    expect(nameInput.value).toBe("Spring_v1");

    // Pick "Carousel" type chip
    const carouselRadio = [...document.querySelectorAll('[role="radio"]')].find((r) => r.textContent === "Carousel") as HTMLElement;
    await act(async () => carouselRadio.click());

    // Upload 1 file
    const uploadBtn = findButton("Upload 1 file")!;
    await act(async () => uploadBtn.click());
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(createCollection).not.toHaveBeenCalled();
    expect(uploadFile).toHaveBeenCalledWith("lib_1", f1, expect.any(Function), undefined, undefined, { signal: expect.any(AbortSignal), finals: true });
    expect(createPiece).toHaveBeenCalledWith("lib_1", {
      label: "Spring_v1",
      finals: true,
      kind: "carousel",
      folderId: null,
    });
    expect(addPieceItem).toHaveBeenCalledWith("lib_1", "pce_new", "ver_s1");
    expect(onUploaded).toHaveBeenCalledTimes(1);
  });

  it("does not create an empty piece when all new-piece file uploads fail", async () => {
    vi.mocked(listSessions).mockResolvedValue([]);
    vi.mocked(uploadFile).mockRejectedValue(new Error("Upload failed"));

    const onUploaded = vi.fn();
    const f1 = new File(["a"], "Broken.mp4", { type: "video/mp4" });

    activeRoot = createRoot(host);
    await act(async () =>
      activeRoot!.render(
        <FinalsUploadDialog
          libraryId="lib_1"
          finalsId="col_f"
          pieces={[]}
          initialFiles={[f1]}
          onClose={() => {}}
          onUploaded={onUploaded}
        />,
      ),
    );
    await act(async () => void Promise.resolve());

    const newTab = [...document.querySelectorAll('[role="tab"]')].find((t) => t.textContent?.includes("New piece")) as HTMLElement;
    await act(async () => newTab.focus());

    const uploadBtn = findButton("Upload 1 file")!;
    await act(async () => uploadBtn.click());
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(createPiece).not.toHaveBeenCalled();
    expect(addPieceItem).not.toHaveBeenCalled();
    expect(onUploaded).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Upload failed");
  });

  it("aborts the in-flight upload and still refreshes Finals when cancelled after a file succeeds", async () => {
    vi.mocked(listSessions).mockResolvedValue([]);
    vi.mocked(getAsset).mockResolvedValue({ versionId: "ver_1" } as never);
    vi.mocked(addPieceItem).mockResolvedValue(samplePiece);

    let secondSignal: AbortSignal | undefined;
    let rejectSecond!: (err: unknown) => void;
    vi.mocked(uploadFile)
      .mockResolvedValueOnce({ assetId: "ast_1" })
      .mockImplementationOnce((_lib, _file, _onBytes, _col, _ref, opts) => {
        secondSignal = opts?.signal;
        return new Promise((_res, rej) => {
          rejectSecond = rej;
          opts?.signal?.addEventListener("abort", () => rej(new DOMException("Aborted", "AbortError")));
        });
      });

    const onUploaded = vi.fn();
    const onClose = vi.fn();
    const f1 = new File(["a"], "clip_1.mp4", { type: "video/mp4" });
    const f2 = new File(["b"], "clip_2.mp4", { type: "video/mp4" });

    activeRoot = createRoot(host);
    await act(async () =>
      activeRoot!.render(
        <FinalsUploadDialog
          libraryId="lib_1"
          finalsId="col_f"
          pieces={[samplePiece]}
          initialFiles={[f1, f2]}
          onClose={onClose}
          onUploaded={onUploaded}
        />,
      ),
    );
    await act(async () => void Promise.resolve());

    const pieceTab = [...document.querySelectorAll('[role="tab"]')].find((t) => t.textContent?.includes("Existing piece")) as HTMLElement;
    await act(async () => pieceTab.focus());

    const uploadBtn = findButton("Upload 2 files")!;
    await act(async () => {
      uploadBtn.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(secondSignal).toBeDefined();
    expect(secondSignal!.aborted).toBe(false);

    // Click Cancel while file 2 is still uploading
    const cancelBtn = findButton("Cancel")!;
    await act(async () => {
      cancelBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(secondSignal!.aborted).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onUploaded).toHaveBeenCalledTimes(1);
    void rejectSecond;
  });

  it("uploads files into an existing Finals piece and opens it", async () => {
    vi.mocked(listSessions).mockResolvedValue([]);
    vi.mocked(uploadFile).mockResolvedValue({ assetId: "ast_ex" });
    vi.mocked(getAsset).mockResolvedValue({ versionId: "ver_ex" } as never);
    vi.mocked(addPieceItem).mockResolvedValue(samplePiece);

    const onUploaded = vi.fn();
    const onOpenPiece = vi.fn();
    const onClose = vi.fn();
    const f1 = new File(["a"], "extra.mp4", { type: "video/mp4" });

    activeRoot = createRoot(host);
    await act(async () =>
      activeRoot!.render(
        <FinalsUploadDialog
          libraryId="lib_1"
          finalsId="col_f"
          pieces={[samplePiece]}
          initialFiles={[f1]}
          onClose={onClose}
          onUploaded={onUploaded}
          onOpenPiece={onOpenPiece}
        />,
      ),
    );
    await act(async () => void Promise.resolve());

    const pieceTab = [...document.querySelectorAll('[role="tab"]')].find((t) => t.textContent?.includes("Existing piece")) as HTMLElement;
    await act(async () => pieceTab.focus());

    const uploadBtn = findButton("Upload 1 file")!;
    await act(async () => uploadBtn.click());
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(uploadFile).toHaveBeenCalledWith("lib_1", f1, expect.any(Function), "col_f", undefined, { signal: expect.any(AbortSignal), finals: true });
    expect(addPieceItem).toHaveBeenCalledWith("lib_1", "pce_existing", "ver_ex");
    expect(onUploaded).toHaveBeenCalledTimes(1);

    const openPieceBtn = findButton("Open piece");
    expect(openPieceBtn).toBeDefined();
    await act(async () => openPieceBtn!.click());
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onOpenPiece).toHaveBeenCalledWith("pce_existing");
  });
});
