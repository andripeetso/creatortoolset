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
    const onStack = vi.fn();
    const find = draw({ onDownload: vi.fn(), onShare: vi.fn(), onRename: vi.fn(), onPostLink: vi.fn(), onPosted: vi.fn(), onKind: vi.fn(), onStack, ...folderActions, onTrash: vi.fn() });
    const over = dragOnto(find("Piece a"), find("Piece b"));
    expect(over.defaultPrevented).toBe(true);
    expect(onStack).toHaveBeenCalledTimes(1);
    expect(onStack.mock.calls[0][0].id).toBe("b");
    expect(onStack.mock.calls[0][1][0].id).toBe("a");
  });

  it("files dragged onto a card pass through to the page's Upload drop", () => {
    const find = draw({ onDownload: vi.fn(), onShare: vi.fn(), onRename: vi.fn(), onPostLink: vi.fn(), onPosted: vi.fn(), onKind: vi.fn(), onStack: vi.fn(), ...folderActions, onTrash: vi.fn() });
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
  const actions = (onMove = vi.fn()) => ({ onDownload: vi.fn(), onShare: vi.fn(), onRename: vi.fn(), onPostLink: vi.fn(), onPosted: vi.fn(), onKind: vi.fn(), onStack: vi.fn(), ...folderActions, onMove, onTrash: vi.fn() });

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
    expect(onMove.mock.calls[0][0][0].id).toBe("a");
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
    const find = draw({ onDownload: vi.fn(), onShare: vi.fn(), onRename, onPostLink: vi.fn(), onPosted: vi.fn(), onKind: vi.fn(), onStack: vi.fn(), ...folderActions, onTrash: vi.fn() });
    act(() => void find("Piece b").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
    const rename = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((m) => m.textContent === "Rename")!;
    act(() => rename.click());
    expect(onRename.mock.calls[0][0].id).toBe("b");
  });
});

describe("Finals selection", () => {
  const all = () => ({ onDownload: vi.fn(), onShare: vi.fn(), onRename: vi.fn(), onPostLink: vi.fn(), onPosted: vi.fn(), onKind: vi.fn(), onStack: vi.fn(), ...folderActions, onTrash: vi.fn() });
  const press = (name: string) => act(() => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === name)!.click());

  it("⌘-click picks cards, and Stack joins the rest into the first one picked", () => {
    const actions = all();
    const find = draw(actions, { pieces: [piece("a"), piece("b"), piece("c")] });
    for (const n of ["c", "a"]) act(() => void find(`Piece ${n}`).dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true })));
    expect(document.body.textContent).toContain("2 selected");
    press("Stack");
    expect(actions.onStack.mock.calls[0][0].id).toBe("c");
    expect(actions.onStack.mock.calls[0][1].map((p: Piece) => p.id)).toEqual(["a"]);
    expect(document.body.textContent).not.toContain("selected");
  });

  it("Stack with… in the menu finds a piece by name and stacks it into the one that was right-clicked", () => {
    const actions = all();
    const find = draw(actions);
    act(() => void find("Piece b").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
    act(() => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((m) => m.textContent === "Stack with…")!.click());
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain("Stack into Piece b");
    const rows = [...dialog.querySelectorAll("button")].filter((b) => b.textContent?.includes("version"));
    expect(rows).toHaveLength(1);
    act(() => rows[0]!.click());
    expect(actions.onStack.mock.calls[0].map((x: Piece | Piece[]) => (Array.isArray(x) ? x[0]!.id : x.id))).toEqual(["b", "a"]);
  });

  it("a viewer has nothing to pick with", () => {
    draw({ onDownload: vi.fn() });
    expect(document.querySelector('[role="checkbox"]')).toBeNull();
  });
});
