// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Piece, PieceItem, PostHint, Posting } from "@contracts/library";
import { PostsCard } from "./FinalsPosts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const item = (id: string, postings: Posting[] = []): PieceItem => ({ id, label: id, position: 1, winner: true, versionId: `${id}-v`, externalRef: null, postDescription: null, postings });
const pieceOf = (...items: PieceItem[]): Piece => ({ id: "pce_1", label: "Hanging", collectionId: "col_f", createdBy: "owner", items });
const posting = (url: string | null): Posting => ({ id: 7, platform: "instagram", url, postedAt: 1000, createdBy: "owner" });
const hints: PostHint[] = [
  { url: "https://www.instagram.com/p/HANG1/", shortcode: "HANG1", takenAt: 1000, caption: "Hanging upside down builds grip", match: true },
  { url: "https://www.instagram.com/p/NAPS1/", shortcode: "NAPS1", takenAt: 3000, caption: "Naps and mood", match: false },
];
const answer = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

function Shown({ first, locked = false }: { first: Piece; locked?: boolean }) {
  const [piece, setPiece] = useState(first);
  return (
    <PostsCard
      libraryId="lib_tiny"
      piece={piece}
      item={piece.items[0]!}
      items={piece.items}
      text="Hanging upside down"
      locked={locked}
      readOnly={false}
      change={(call) => void call().then(setPiece)}
      onPiece={setPiece}
      onError={() => {}}
    />
  );
}

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("PostsCard", () => {
  it("offers the account's own posts, the matching one marked, and links one with a click", async () => {
    const asked = vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === "POST" ? answer(pieceOf(item("i1", [posting(JSON.parse(String(init.body)).url)]))) : answer({ posts: hints }),
    );
    vi.stubGlobal("fetch", asked);
    await act(async () => root.render(<Shown first={pieceOf(item("i1"))} />));
    expect(asked.mock.calls[0]![0]).toBe("/api/library/lib_tiny/pieces/pce_1/post-hints?text=Hanging%20upside%20down");
    expect(host.textContent).toContain("Hanging upside down builds grip");
    expect(host.textContent).toContain("Matches the description");

    const link = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Link")!;
    await act(async () => link.click());
    const sent = asked.mock.calls.find((c) => c[1]?.method === "POST")!;
    expect(sent[0]).toBe("/api/library/lib_tiny/pieces/pce_1/items/i1/postings");
    expect(JSON.parse(String(sent[1]!.body))).toEqual({ platform: "instagram", url: "https://www.instagram.com/p/HANG1/" });
    // linked: its row shows, and nothing more is offered
    expect(host.textContent).toContain("instagram.com/p/HANG1/");
    expect(host.textContent).not.toContain("Naps and mood");
  });

  it("a row with no link says so and is still offered posts; a carousel shows every slide's postings and asks for nothing once one is linked", async () => {
    const asked = vi.fn(async () => answer({ posts: hints }));
    vi.stubGlobal("fetch", asked);
    await act(async () => root.render(<Shown first={pieceOf(item("i1", [posting(null)]))} />));
    expect(host.textContent).toContain("No link yet");
    expect(host.textContent).toContain("Naps and mood");
    // while a change runs the posts stay, their buttons wait, and nothing is read again
    await act(async () => root.render(<Shown first={pieceOf(item("i1", [posting(null)]))} locked />));
    expect(host.textContent).toContain("Naps and mood");
    expect([...host.querySelectorAll("button")].filter((b) => b.textContent?.trim() === "Link").every((b) => b.disabled)).toBe(true);
    expect(asked).toHaveBeenCalledTimes(1);

    asked.mockClear();
    await act(async () => root.render(<Shown key="carousel" first={pieceOf(item("s1"), item("s2", [posting("https://www.instagram.com/p/DONE1/")]))} />));
    expect(host.textContent).toContain("instagram.com/p/DONE1/");
    expect(asked).not.toHaveBeenCalled();
  });
});
