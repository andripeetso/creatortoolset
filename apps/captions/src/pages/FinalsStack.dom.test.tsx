// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Piece, PieceItem } from "@contracts/library";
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
const piece = (id: string): Piece => ({ id, label: `Piece ${id}`, collectionId: "col_f", createdBy: "owner", items: [item(`v-${id}`)] });

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = "";
});

function draw(actions: PieceActions | Pick<PieceActions, "onDownload">) {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() =>
    root!.render(
      <MemoryRouter>
        <FinalsView hasFinals pieces={[piece("a"), piece("b")]} cards={[]} picked={{}} onFacets={() => {}} actions={actions} />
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
    const find = draw({ onDownload: vi.fn(), onShare: vi.fn(), onPostLink: vi.fn(), onPosted: vi.fn(), onKind: vi.fn(), onMerge, onTrash: vi.fn() });
    const over = dragOnto(find("Piece a"), find("Piece b"));
    expect(over.defaultPrevented).toBe(true);
    expect(onMerge).toHaveBeenCalledTimes(1);
    expect(onMerge.mock.calls[0][0].id).toBe("b");
    expect(onMerge.mock.calls[0][1].id).toBe("a");
  });

  it("files dragged onto a card pass through to the page's Upload drop", () => {
    const find = draw({ onDownload: vi.fn(), onShare: vi.fn(), onPostLink: vi.fn(), onPosted: vi.fn(), onKind: vi.fn(), onMerge: vi.fn(), onTrash: vi.fn() });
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
