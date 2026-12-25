// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Piece, PieceFolder, PieceItem } from "@contracts/library";
import { FinalsView, type PieceActions } from "./FinalsPage";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const item = (versionId: string): PieceItem => ({
  id: `i-${versionId}`,
  label: null,
  position: 1,
  winner: true,
  versionId,
  externalRef: null,
  postDescription: null,
  postings: [],
});
const piece = (id: string, folderId?: string): Piece => ({ id, label: `Piece ${id}`, collectionId: "col_f", folderId, createdBy: "owner", items: [item(`v-${id}`)] });
const folderActions = { onMove: vi.fn(), onRenameFolder: vi.fn(), onDeleteFolder: vi.fn() };

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = "";
});

function draw(
  actions: PieceActions | Pick<PieceActions, "onDownload">,
  { pieces = [piece("a"), piece("b")], folders = [], folder = null }: { pieces?: Piece[]; folders?: PieceFolder[]; folder?: string | null } = {},
) {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() =>
    root!.render(
      <MemoryRouter>
        <FinalsView hasFinals pieces={pieces} cards={[]} picked={{}} onFacets={() => {}} folders={folders} folder={folder} actions={actions} />
      </MemoryRouter>,
    ),
  );
  return (label: string) => [...host.querySelectorAll("a")].find((a) => a.textContent?.includes(label))!;
}

// a drag between two cards: what the browser carries from dragstart to drop
function dragOnto(from: HTMLElement, onto: HTMLElement) {
  const data = new Map<string, string>();
  const transfer = {
    get types() {
      return [...data.keys()];
    },
    files: [],
    effectAllowed: "all",
    setData: (k: string, v: string) => data.set(k, v),
    getData: (k: string) => data.get(k) ?? "",
  };
  const fire = (el: HTMLElement, type: string) => {
    const e = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(e, "dataTransfer", { value: transfer });
    act(() => el.dispatchEvent(e));
    return e;
  };
  fire(from, "dragstart");
  const over = fire(onto, "dragover");
  fire(onto, "drop");
  return over;
}

describe("Finals stacking", () => {
  it("dropping one piece on another stacks it there (the menu's merge)", () => {
    const onMerge = vi.fn();
    const find = draw({ onDownload: vi.fn(), onShare: vi.fn(), onRename: vi.fn(), onPostLink: vi.fn(), onPosted: vi.fn(), onKind: vi.fn(), onMerge, ...folderActions, onTrash: vi.fn() });
    const over = dragOnto(find("Piece a"), find("Piece b"));
    expect(over.defaultPrevented).toBe(true);
    expect(onMerge).toHaveBeenCalledTimes(1);
    expect(onMerge.mock.calls[0][0].id).toBe("b");
    expect(onMerge.mock.calls[0][1].id).toBe("a");
  });

  it("files dragged onto a card pass through to the page's Upload drop", () => {
    const find = draw({ onDownload: vi.fn(), onShare: vi.fn(), onRename: vi.fn(), onPostLink: vi.fn(), onPosted: vi.fn(), onKind: vi.fn(), onMerge: vi.fn(), ...folderActions, onTrash: vi.fn() });
    const e = new Event("dragover", { bubbles: true, cancelable: true });
    Object.defineProperty(e, "dataTransfer", { value: { types: ["Files"], files: [], getData: () => "" } });
    act(() => find("Piece b").dispatchEvent(e));
    expect(e.defaultPrevented).toBe(false);
  });

  it("a viewer's cards do not drag", () => {
    const find = draw({ onDownload: vi.fn() });
    expect(find("Piece a").getAttribute("draggable")).toBeNull();
    expect(dragOnto(find("Piece a"), find("Piece b")).defaultPrevented).toBe(false);
  });
});

describe("Finals folders", () => {
  const spring: PieceFolder = { id: "pfd_1", name: "Spring", createdBy: "owner" };
  const pieces = [piece("a"), piece("b"), piece("c", "pfd_1")];
  const actions = (onMove = vi.fn()) => ({ onDownload: vi.fn(), onShare: vi.fn(), onRename: vi.fn(), onPostLink: vi.fn(), onPosted: vi.fn(), onKind: vi.fn(), onMerge: vi.fn(), ...folderActions, onMove, onTrash: vi.fn() });

  it("the top level shows the folder and the loose pieces; a filed piece waits inside its folder", () => {
    const find = draw(actions(), { pieces, folders: [spring] });
    expect(find("Spring").getAttribute("href")).toBe("/finals?folder=pfd_1");
    expect(find("1 piece")).toBe(find("Spring"));
    expect(find("Piece a")).toBeDefined();
    expect(find("Piece c")).toBeUndefined();
  });

  it("an open folder shows only its pieces", () => {
    const find = draw(actions(), { pieces, folders: [spring], folder: "pfd_1" });
    expect(find("Piece c")).toBeDefined();
    expect(find("Piece a")).toBeUndefined();
    expect(find("Spring")).toBeUndefined();
  });

  it("dropping a piece on a folder files it there", () => {
    const onMove = vi.fn();
    const find = draw(actions(onMove), { pieces, folders: [spring] });
    expect(dragOnto(find("Piece a"), find("Spring")).defaultPrevented).toBe(true);
    expect(onMove).toHaveBeenCalledTimes(1);
    expect(onMove.mock.calls[0][0].id).toBe("a");
    expect(onMove.mock.calls[0][1]).toBe("pfd_1");
  });

  it("a viewer's folders take no drops", () => {
    const find = draw({ onDownload: vi.fn() }, { pieces, folders: [spring] });
    expect(dragOnto(find("Piece a"), find("Spring")).defaultPrevented).toBe(false);
  });
});

describe("Finals right-click menu", () => {
  it("Rename asks for the piece that was right-clicked", () => {
    const onRename = vi.fn();
    const find = draw({ onDownload: vi.fn(), onShare: vi.fn(), onRename, onPostLink: vi.fn(), onPosted: vi.fn(), onKind: vi.fn(), onMerge: vi.fn(), ...folderActions, onTrash: vi.fn() });
    act(() => void find("Piece b").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
    const rename = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((m) => m.textContent === "Rename")!;
    act(() => rename.click());
    expect(onRename.mock.calls[0][0].id).toBe("b");
  });
});
