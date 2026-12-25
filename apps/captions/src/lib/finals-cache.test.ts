import { beforeEach, expect, it } from "vitest";
import type { LibrarySummary, Piece, PieceItem } from "@contracts/library";
import { useAuth } from "./auth";
import { changeFinals, finalsKey, pieceFromList, pieceKey, restored, savedPieces, stacked, type FinalsLists } from "./finals-cache";
import { putCached, readCached } from "./local-cache";

const item = (id: string, winner = false): PieceItem => ({ id, label: null, position: 1, winner, versionId: `v-${id}`, externalRef: null, postDescription: null, postings: [] });
const piece = (id: string): Piece => ({ id, label: id, collectionId: "col_f", createdBy: "owner", items: [item(`i-${id}`, true)] });
const names = () => savedPieces("lib").map((p) => p.id);

beforeEach(() => {
  useAuth.setState({ me: { username: "tiny" } as never });
  putCached("tiny", "/api/library", [{ id: "lib", name: "Library" } as LibrarySummary]);
  putCached("tiny", finalsKey("lib", "col_f"), { pieces: [piece("a"), piece("b"), piece("c")], cards: [], workshop: {}, folders: [] } satisfies FinalsLists);
});

it("a stack shows before the server answers, and Undo puts every piece back in its place", async () => {
  let answer!: () => void;
  const before = savedPieces("lib");
  const sent = changeFinals("lib", ["c", "a"], stacked("c", ["a"]), () => new Promise<void>((done) => (answer = done)));
  expect(names()).toEqual(["b", "c"]);
  expect(savedPieces("lib")[1]!.items.map((i) => [i.id, i.position, i.winner])).toEqual([["i-c", 1, true], ["i-a", 2, false]]);
  answer();
  await sent;
  expect(restored(before, ["c", "a"])(savedPieces("lib"))).toEqual(before);
});

it("a refused change is taken back", async () => {
  await expect(changeFinals("lib", ["a"], (ps) => ps.slice(1), () => Promise.reject(new Error("No")))).rejects.toThrow("No");
  expect(names()).toEqual(["a", "b", "c"]);
});

it("a piece opens from the list, and never from a copy older than a change made in the list", async () => {
  expect(pieceFromList("b")?.found?.piece.label).toBe("b");
  putCached("tiny", pieceKey("b"), { old: true });
  await changeFinals("lib", ["b"], (ps) => ps.map((p) => (p.id === "b" ? { ...p, label: "New" } : p)), async () => {});
  expect(readCached("tiny", pieceKey("b"))).toBeNull();
  expect(pieceFromList("b")?.found?.piece.label).toBe("New");
});
