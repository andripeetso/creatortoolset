// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router";
import type { AssetCard, Piece, PieceItem } from "@contracts/library";
import { addPieceItem, describeFinalsPiece, getAsset, patchPieceItem, renamePiece, reorderPieceItems, uploadFile } from "@/lib/library";
import { PieceEditor } from "./FinalsPiece";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/lib/library", async (real) => ({
  ...(await real<typeof import("@/lib/library")>()),
  getPublish: async () => ({ accounts: [], publications: [] }),
  uploadFile: vi.fn(),
  getAsset: vi.fn(),
  addPieceItem: vi.fn(),
  reorderPieceItems: vi.fn(),
  patchPieceItem: vi.fn(),
  renamePiece: vi.fn(),
  describeFinalsPiece: vi.fn(),
  getFinalsDescribeStatus: vi.fn(async () => ({ status: "idle", targets: [], completed: [] })),
  postHints: vi.fn(async () => []), // the Posts card's suggestions have their own test (FinalsPosts.dom.test.tsx)
}));

vi.mock("@/lib/play-here", () => ({
  usePlayFrom: (src: string) => ({ src, onError: undefined }),
}));

vi.mock("@/lib/here", () => ({
  localOf: vi.fn(),
}));

const card = (versionId: string, title: string): AssetCard => ({
  id: `ast_${versionId}`,
  libraryId: "lib_tiny",
  kind: "video",
  title,
  versionId,
  versionN: 1,
  tags: [],
  aiTags: [],
  state: "ready",
});

const item = (id: string, versionId: string, position: number, label: string): PieceItem => ({
  id,
  label,
  position,
  winner: position === 1,
  versionId,
  externalRef: null,
  postDescription: null,
  postings: [],
});

function fileDropEvent(files: File[]) {
  const dt = { types: ["Files"], files };
  const ev = new Event("drop", { bubbles: true, cancelable: true });
  Object.defineProperty(ev, "dataTransfer", { value: dt });
  return ev;
}

function pointerEvent(type: string, clientY: number) {
  return new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, pointerId: 1, clientY });
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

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

describe("PieceEditor interactions", () => {
  it("matches the player to the selected version while the badge follows the winner", async () => {
    const piece: Piece = { id: "movie", label: "Promo", collectionId: "col_f", createdBy: "owner",
      items: [item("i1", "v1", 1, "Full"), item("i2", "v2", 2, "Short")] };
    const cards = [{ ...card("v1", "Full"), width: 1920, height: 1080 }, { ...card("v2", "Short"), width: 1080, height: 1920 }];
    activeRoot = createRoot(host);
    await act(async () => activeRoot!.render(<PieceEditor libraryId="lib_tiny" piece={piece} cards={cards} onPiece={() => {}} onGone={() => {}} />));
    expect(host.querySelector("video")?.parentElement?.style.aspectRatio).toBe("1920 / 1080");
    await act(async () => host.querySelectorAll<HTMLButtonElement>("[data-pick]")[1]!.click());
    expect(host.querySelector("video")?.parentElement?.style.aspectRatio).toBe("1080 / 1920");
    expect(host.querySelector("header")?.textContent).toContain("YouTube");
  });

  it("Download asks the server for the one version's file first, and says its refusal in place of saving it", async () => {
    const piece: Piece = { id: "pce_dl", label: "Promo", collectionId: "col_f", createdBy: "owner", items: [item("i1", "v1", 1, "Promo cut.mp4")] };
    const refusal = "Upload is off for this workspace.";
    const asked = vi.fn(async (_url: string) => new Response(JSON.stringify({ error: refusal }), { status: 409, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", asked);
    const saved = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    try {
      activeRoot = createRoot(host);
      await act(async () => activeRoot!.render(<PieceEditor libraryId="lib_tiny" piece={piece} cards={[card("v1", "Promo")]} onPiece={() => {}} onGone={() => {}} />));
      const button = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Download")!;
      await act(async () => button.click());
      expect(asked.mock.calls.map(([url]) => url)).toContain("/api/library/media/v1/source?name=Promo%20cut.mp4&check=1");
      expect(host.textContent).toContain(refusal);
      expect(saved).not.toHaveBeenCalled();
    } finally {
      saved.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("visibly drags and optimistically reorders versions via pointer capture on the drag handle", async () => {
    const initial: Piece = {
      id: "pce_1",
      label: "Promo",
      collectionId: "col_f",
      createdBy: "owner",
      items: [
        item("i1", "v1", 1, "First"),
        item("i2", "v2", 2, "Second"),
        item("i3", "v3", 3, "Third"),
      ],
    };
    const cards = [card("v1", "First"), card("v2", "Second"), card("v3", "Third")];
    const reorderDeferred = deferred<Piece>();
    vi.mocked(reorderPieceItems).mockReturnValue(reorderDeferred.promise);
    const reordered: Piece = {
      ...initial,
      items: [
        { ...initial.items[2], position: 1 },
        { ...initial.items[0], position: 2 },
        { ...initial.items[1], position: 3 },
      ],
    };

    function Harness() {
      const [p, setP] = useState(initial);
      return <PieceEditor libraryId="lib_tiny" piece={p} cards={cards} onPiece={setP} onGone={() => {}} />;
    }

    activeRoot = createRoot(host);
    await act(async () => activeRoot!.render(<Harness />));

    const rows = () => [...host.querySelectorAll('ol[aria-label="Versions"] > li')] as HTMLLIElement[];
    // Give rows deterministic vertical geometry (50px tall, 10px apart -> mids 125, 185, 245)
    rows().forEach((li, idx) => {
      const top = 100 + idx * 60;
      li.getBoundingClientRect = () => ({ top, bottom: top + 50, left: 0, right: 300, width: 300, height: 50, x: 0, y: top, toJSON: () => ({}) });
    });

    const handle = host.querySelector('button[aria-label="Drag Third"]') as HTMLButtonElement;
    handle.setPointerCapture = vi.fn();
    handle.hasPointerCapture = vi.fn(() => true);
    handle.releasePointerCapture = vi.fn();

    // Pointer down on 3rd row handle (y=245), drag up to 1st row (y=120)
    await act(async () => void handle.dispatchEvent(pointerEvent("pointerdown", 245)));
    expect(handle.setPointerCapture).toHaveBeenCalledWith(1);

    await act(async () => void handle.dispatchEvent(pointerEvent("pointermove", 120)));
    // Dragged row visibly translates with the cursor
    expect(rows()[2]!.style.transform).toBe("translateY(-125px)");

    // Release pointer -> order updates immediately (optimistically) BEFORE reorderPieceItems resolves
    await act(async () => void handle.dispatchEvent(pointerEvent("pointerup", 120)));
    expect(rows().map((r) => r.textContent)).toEqual([
      expect.stringContaining("Third"),
      expect.stringContaining("First"),
      expect.stringContaining("Second"),
    ]);
    expect(reorderPieceItems).toHaveBeenCalledTimes(1);
    expect(reorderPieceItems).toHaveBeenCalledWith("lib_tiny", "pce_1", ["i3", "i1", "i2"]);

    reorderDeferred.resolve(reordered);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(rows().map((r) => r.textContent)).toEqual([
      expect.stringContaining("Third"),
      expect.stringContaining("First"),
      expect.stringContaining("Second"),
    ]);
  });

  it("rolls back optimistic reorder and shows error when reorderPieceItems fails", async () => {
    const initial: Piece = {
      id: "pce_1",
      label: "Promo",
      collectionId: "col_f",
      createdBy: "owner",
      items: [item("i1", "v1", 1, "First"), item("i2", "v2", 2, "Second")],
    };
    vi.mocked(reorderPieceItems).mockRejectedValueOnce(new Error("Network down"));

    function Harness() {
      const [p, setP] = useState(initial);
      return <PieceEditor libraryId="lib_tiny" piece={p} cards={[card("v1", "First"), card("v2", "Second")]} onPiece={setP} onGone={() => {}} />;
    }

    activeRoot = createRoot(host);
    await act(async () => activeRoot!.render(<Harness />));

    const rows = () => [...host.querySelectorAll('ol[aria-label="Versions"] > li')] as HTMLLIElement[];
    rows().forEach((li, idx) => {
      const top = 100 + idx * 60;
      li.getBoundingClientRect = () => ({ top, bottom: top + 50, left: 0, right: 300, width: 300, height: 50, x: 0, y: top, toJSON: () => ({}) });
    });

    const handle = host.querySelector('button[aria-label="Drag Second"]') as HTMLButtonElement;
    await act(async () => void handle.dispatchEvent(pointerEvent("pointerdown", 185)));
    await act(async () => void handle.dispatchEvent(pointerEvent("pointermove", 120)));
    await act(async () => void handle.dispatchEvent(pointerEvent("pointerup", 120)));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(rows().map((r) => r.textContent)).toEqual([
      expect.stringContaining("First"),
      expect.stringContaining("Second"),
    ]);
    expect(host.textContent).toContain("Network down");
  });

  it("shows all dropped files immediately in natural name order and updates piece + cards after each lands", async () => {
    const initial: Piece = {
      id: "pce_1",
      label: "Promo",
      collectionId: "col_f",
      createdBy: "owner",
      items: [item("i1", "v1", 1, "Existing")],
    };
    const d1 = deferred<{ assetId: string }>();
    const d2 = deferred<{ assetId: string }>();
    const d3 = deferred<{ assetId: string }>();
    vi.mocked(uploadFile)
      .mockReturnValueOnce(d1.promise)
      .mockReturnValueOnce(d2.promise)
      .mockReturnValueOnce(d3.promise);
    vi.mocked(getAsset).mockImplementation(async (_l, id) => ({ versionId: `ver_${id}` }) as never);

    let count = 1;
    vi.mocked(addPieceItem).mockImplementation(async (_l, _p, versionId) => {
      count++;
      return {
        ...initial,
        items: [
          ...initial.items,
          ...Array.from({ length: count - 1 }, (_, k) => item(`added_${k}`, k === count - 2 ? versionId : `prev_${k}`, k + 2, `File ${k}`)),
        ],
      };
    });

    const onPieceSpy = vi.fn();
    const onReloadSpy = vi.fn();
    function Harness() {
      const [p, setP] = useState(initial);
      return (
        <PieceEditor
          libraryId="lib_tiny"
          piece={p}
          cards={[card("v1", "Existing")]}
          onPiece={(next) => {
            onPieceSpy(next);
            setP(next);
          }}
          onReload={onReloadSpy}
          onGone={() => {}}
        />
      );
    }

    activeRoot = createRoot(host);
    await act(async () => activeRoot!.render(<Harness />));

    // Drop out-of-order files: v10, v2, v1 -> should queue as v1, v2, v10
    const f10 = new File(["a"], "clip_v10.mp4", { type: "video/mp4" });
    const f2 = new File(["b"], "clip_v2.mp4", { type: "video/mp4" });
    const f1 = new File(["c"], "clip_v1.mp4", { type: "video/mp4" });
    await act(async () => void host.firstElementChild!.dispatchEvent(fileDropEvent([f10, f2, f1])));

    // Queue is immediately visible with all 3 files sorted naturally
    const queueEl = host.querySelector('[aria-label="Upload queue"]')!;
    expect(queueEl).not.toBeNull();
    const names = [...queueEl.querySelectorAll("li")].map((li) => li.textContent ?? "");
    expect(names).toHaveLength(3);
    expect(names[0]).toContain("clip_v1.mp4");
    expect(names[1]).toContain("clip_v2.mp4");
    expect(names[1]).toContain("Queued");
    expect(names[2]).toContain("clip_v10.mp4");
    expect(names[2]).toContain("Queued");

    // Finish first file -> piece AND cards refresh immediately before remaining files finish
    await act(async () => {
      d1.resolve({ assetId: "a1" });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onPieceSpy).toHaveBeenCalledTimes(1);
    expect(onReloadSpy).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[aria-label="Upload queue"]')?.textContent).toContain("Done");

    // Finish remaining files -> queue clears automatically when all succeed
    await act(async () => {
      d2.resolve({ assetId: "a2" });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      d3.resolve({ assetId: "a3" });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onPieceSpy).toHaveBeenCalledTimes(3);
    expect(onReloadSpy).toHaveBeenCalledTimes(3);
    expect(host.querySelector('[aria-label="Upload queue"]')).toBeNull();
  });

  it("aborts in-flight drop uploads when PieceEditor unmounts so remaining files are not uploaded or attached", async () => {
    const initial: Piece = {
      id: "pce_1",
      label: "Promo",
      collectionId: "col_f",
      createdBy: "owner",
      items: [item("i1", "v1", 1, "Existing")],
    };
    const d1 = deferred<{ assetId: string }>();
    let seenSignal: AbortSignal | undefined;
    vi.mocked(uploadFile).mockImplementationOnce((_lib, _file, _onProg, _col, _src, opts) => {
      seenSignal = opts?.signal;
      return d1.promise;
    });

    activeRoot = createRoot(host);
    await act(async () => activeRoot!.render(<PieceEditor libraryId="lib_tiny" piece={initial} cards={[card("v1", "Existing")]} onPiece={() => {}} onGone={() => {}} />));

    const f1 = new File(["a"], "a.mp4", { type: "video/mp4" });
    const f2 = new File(["b"], "b.mp4", { type: "video/mp4" });
    await act(async () => void host.firstElementChild!.dispatchEvent(fileDropEvent([f1, f2])));
    expect(seenSignal?.aborted).toBe(false);

    // Unmount (closing the piece window) aborts the signal immediately
    act(() => activeRoot!.unmount());
    activeRoot = null;
    expect(seenSignal?.aborted).toBe(true);

    // Even if the first upload promise later resolves, nothing is attached and file 2 never starts
    d1.resolve({ assetId: "a1" });
    await Promise.resolve();
    await Promise.resolve();
    expect(uploadFile).toHaveBeenCalledTimes(1);
    expect(addPieceItem).not.toHaveBeenCalled();
  });

  it("shows synced Workshop descriptions and triggers Write description / Write all", async () => {
    const piece: Piece = {
      id: "pce_desc",
      label: "Promo",
      collectionId: "col_f",
      createdBy: "owner",
      items: [item("i1", "v1", 1, "Promo_v1"), item("i2", "v2", 2, "Promo_v2")],
    };
    const linked = {
      sessionId: "ses_1",
      status: "toPost",
      description: "Main workshop caption",
      versions: {
        i1: { text: "Version one synced caption", author: "ai" as const },
      },
    };
    vi.mocked(describeFinalsPiece).mockResolvedValue({
      ok: true,
      status: "done",
      targets: ["i1"],
      completed: ["i1"],
      sessionId: "ses_1",
    });
    const onReload = vi.fn();

    activeRoot = createRoot(host);
    await act(async () =>
      activeRoot!.render(
        <MemoryRouter>
          <PieceEditor
            libraryId="lib_tiny"
            piece={piece}
            cards={[card("v1", "Promo_v1"), card("v2", "Promo_v2")]}
            linked={linked}
            onOpenSession={() => {}}
            onPiece={() => {}}
            onReload={onReload}
            onGone={() => {}}
          />
        </MemoryRouter>,
      ),
    );

    const textarea = () => host.querySelector('textarea[aria-label^="Post description"]') as HTMLTextAreaElement;
    expect(textarea().value).toBe("Version one synced caption");

    // Version 1 already has its own synced description -> Rewrite button + Write all button
    const rewriteBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Rewrite")!;
    expect(rewriteBtn).toBeTruthy();
    const writeAllBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Write all")!;
    expect(writeAllBtn).toBeTruthy();

    await act(async () => rewriteBtn.click());
    expect(describeFinalsPiece).toHaveBeenCalledWith("pce_desc", { versionKey: "i1", rewrite: true, sessionId: "ses_1" });
    expect(onReload).toHaveBeenCalled();

    // Select version 2 -> inherits Main description from Workshop and shows Write description
    const v2Btn = [...host.querySelectorAll('ol[aria-label="Versions"] button')].find((b) => b.textContent?.includes("Promo_v2")) as HTMLElement;
    await act(async () => v2Btn.click());
    expect(textarea().value).toBe("Main workshop caption");
    expect(host.textContent).toContain("Main description");

    const writeAllBtnAfter = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Write all")!;
    await act(async () => writeAllBtnAfter.click());
    expect(describeFinalsPiece).toHaveBeenLastCalledWith("pce_desc", { all: true, rewrite: false, sessionId: "ses_1" });
    expect(describeFinalsPiece).toHaveBeenCalledTimes(2);
  });

  describe("a refused save", () => {
    const initial: Piece = { id: "pce_1", label: "Promo", collectionId: "col_f", createdBy: "owner", items: [item("i1", "v1", 1, "First")] };
    const field = (label: string) => host.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[aria-label^="${label}"]`)!;
    const write = async (label: string, text: string) => {
      const el = field(label);
      await act(async () => {
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, text);
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => void el.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
    };
    const open = async () => {
      function Harness() {
        const [p, setP] = useState(initial);
        return <PieceEditor libraryId="lib_tiny" piece={p} cards={[card("v1", "First")]} onPiece={setP} onGone={() => {}} />;
      }
      activeRoot = createRoot(host);
      await act(async () => activeRoot!.render(<Harness />));
    };

    it("keeps the post description that was written", async () => {
      vi.mocked(patchPieceItem).mockRejectedValueOnce(new Error("Network down"));
      await open();
      await write("Post description", "A long new caption");
      expect(host.textContent).toContain("Network down");
      expect(field("Post description").value).toBe("A long new caption");
    });

    it("of two changes in a row leaves neither on screen, and one that went through stays", async () => {
      const first = deferred<Piece>();
      const second = deferred<Piece>();
      vi.mocked(renamePiece).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
      await open();
      await write("Piece name", "One");
      await write("Piece name", "Two");
      await act(async () => first.reject(new Error("Network down")));
      await act(async () => second.reject(new Error("Network down")));
      expect(field("Piece name").value).toBe("Promo");

      const saved = deferred<Piece>();
      const refused = deferred<Piece>();
      vi.mocked(renamePiece).mockReturnValueOnce(saved.promise).mockReturnValueOnce(refused.promise);
      await write("Piece name", "One");
      await write("Piece name", "Two");
      await act(async () => refused.reject(new Error("Network down")));
      await act(async () => saved.resolve({ ...initial, label: "One" }));
      expect(field("Piece name").value).toBe("One");
    });
  });
});
