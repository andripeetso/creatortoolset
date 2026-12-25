import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";
import type { AssetCard, Piece, PieceItem } from "@contracts/library";
import { FinalsView, finalsTiles } from "./FinalsPage";

// A test plug-in standing in for the generated registry (plugins.gen): a facet on both pages, one on the Media Library
// only, and one with no scope (which must count as the Media Library only), plus a badge.
vi.mock("../plugins.gen", () => ({
  webPlugins: [
    {
      id: "tiny",
      library: {
        facets: [
          { key: "tiny", label: "Tiny Facet", values: [{ value: "on", label: "Tiny on" }], scope: "both" },
          { key: "libonly", label: "Library Only Facet", values: [{ value: "x", label: "Library x" }], scope: "library" },
          { key: "defaulted", label: "Defaulted Facet", values: [{ value: "y", label: "Defaulted y" }] },
        ],
        badges: () => [{ label: "Tiny badge" }],
      },
    },
  ],
}));

const card = (id: string, o: Partial<AssetCard> = {}): AssetCard => ({
  id,
  libraryId: "lib_tiny",
  kind: "video",
  title: id,
  versionId: `v-${id}`,
  versionN: 1,
  tags: [],
  aiTags: [],
  state: "ready",
  ...o,
});

const item = (versionId: string, o: Partial<PieceItem> = {}): PieceItem => ({
  id: `i-${versionId}`,
  label: null,
  position: 1,
  winner: false,
  versionId,
  externalRef: null,
  postDescription: null,
  postings: [],
  ...o,
});

const piece = (id: string, items: PieceItem[]): Piece => ({ id, label: `Piece ${id}`, collectionId: "col_f", createdBy: "owner", items });

const reel = piece("reel", [item("v-a", { winner: true })]);
const other = piece("other", [item("v-b", { winner: true })]);
const cards = [card("a", { durationS: 42 }), card("b", { kind: "image" })];

describe("Finals pieces", () => {
  it("sorts each piece into a kind from its winner and its versions", () => {
    const shots = piece("shots", [item("v-c"), item("v-d")]);
    const pics = [card("c", { kind: "image" }), card("d", { kind: "image" })];
    const tiles = finalsTiles([reel, shots], [...cards, ...pics], false);
    expect(tiles.map((t) => [t.piece.id, t.kind])).toEqual([
      ["reel", "reel"],
      ["shots", "carousel"],
    ]);
  });

  it("a landscape video is a YouTube piece, and stays two columns wide when set to another type", () => {
    const long = [card("a", { width: 1920, height: 1080 })];
    expect(finalsTiles([reel], long, false)[0]).toMatchObject({ kind: "youtube", wide: true });
    expect(finalsTiles([{ ...reel, kind: "other" }], long, false)[0]).toMatchObject({ kind: "other", wide: true });
    expect(finalsTiles([reel], [card("a", { width: 1080, height: 1920 })], false)[0]).toMatchObject({ kind: "reel", wide: false });
  });

  it("a type set by hand wins over the files: a video set as Other, two pictures set as a Reel", () => {
    const shots = { ...piece("shots", [item("v-b"), item("v-b2")]), kind: "reel" as const };
    const set = finalsTiles([{ ...reel, kind: "other" }, shots], [...cards, card("b2", { kind: "image" })], false);
    expect(set.map((t) => t.kind)).toEqual(["other", "reel"]);
  });
});

describe("FinalsView with a plug-in facet and badge", () => {
  it("draws the plug-in facet group and its badge on the winner's card", () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <FinalsView hasFinals pieces={[reel]} cards={cards} picked={{}} onFacets={() => {}} />
      </MemoryRouter>,
    );
    expect(html).toContain('aria-label="Tiny Facet"');
    expect(html).toContain("Tiny on");
    expect(html).toContain("Tiny badge");
    expect(html).toContain("Piece reel");
  });

  it("ignores a Media Library pick when it narrows Finals", () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <FinalsView hasFinals pieces={[reel, other]} cards={[cards[0]]} picked={{ libonly: ["x"] }} onFacets={() => {}} />
      </MemoryRouter>,
    );
    expect(html).toContain("Piece reel");
    expect(html).toContain("Piece other");
  });

  it("filters the pieces by a picked facet value", () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <FinalsView hasFinals pieces={[reel, other]} cards={[cards[0]]} picked={{ tiny: ["on"] }} onFacets={() => {}} />
      </MemoryRouter>,
    );
    expect(html).toContain("Piece reel");
    expect(html).not.toContain("Piece other");
  });
});
