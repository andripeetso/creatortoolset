import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { LibrarySummary, Piece, PieceItem } from "@contracts/library";
import { useAuth } from "./auth";
import { setCurrentWorkspace } from "./current-workspace";
import { changeFinals, finalsKey, loadFinals, pieceFromList, pieceKey, restored, savedPieces, stacked, type FinalsLists } from "./finals-cache";
import { clearLocalCache, putCached, readCached, refreshCached } from "./local-cache";

const item = (id: string, winner = false): PieceItem => ({ id, label: null, position: 1, winner, versionId: `v-${id}`, externalRef: null, postDescription: null, postings: [] });
const piece = (id: string): Piece => ({ id, label: id, collectionId: "col_f", createdBy: "owner", items: [item(`i-${id}`, true)] });
const names = () => savedPieces("lib").map((p) => p.id);

beforeEach(() => {
  useAuth.setState({ me: { username: "tiny" } as never });
  putCached("tiny", "/api/library", [{ id: "lib", name: "Library" } as LibrarySummary]);
  putCached("tiny", finalsKey("lib", "col_f"), { pieces: [piece("a"), piece("b"), piece("c")], cards: [], workshop: {}, folders: [] } satisfies FinalsLists);
});

afterEach(async () => {
  vi.restoreAllMocks();
  setCurrentWorkspace(null);
  await clearLocalCache();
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

it("a bulk change drops every matching piece prefix in this account across workspaces", async () => {
  const workspaces = [null, "one", "two"];
  const ids = ["a", "ab", "long.id", "a"];
  const keys = ["a", "abc", "a?view=full", "long.id", "long.id/card", "longXid", "long", "c"].map(pieceKey);
  for (const ws of workspaces) {
    setCurrentWorkspace(ws);
    for (const key of keys) {
      putCached("tiny", key, "saved");
      putCached("other", key, "theirs");
    }
  }
  await changeFinals("lib", ids, (ps) => ps, async () => {});
  for (const ws of workspaces) {
    setCurrentWorkspace(ws);
    for (const key of keys) {
      expect(readCached("tiny", key)).toBe(ids.some((id) => key.startsWith(pieceKey(id))) ? null : "saved");
      expect(readCached("other", key)).toBe("theirs");
    }
  }
});

it("a slow piece refresh cannot undo a bulk move, and list reads wait for the pending write even offline", async () => {
  const offline = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
  putCached("tiny", pieceKey("a"), "old");
  const stale = refreshCached(pieceKey("a"), async () => "old");
  let answer!: () => void;
  const move = changeFinals(
    "lib",
    ["a", "b"],
    (ps) => ps.map((p) => (p.id === "c" ? p : { ...p, folderId: "moved" })),
    () => new Promise<void>((done) => (answer = done)),
  );
  const list = loadFinals("lib", "col_f");
  await stale;
  expect(offline).not.toHaveBeenCalled();
  expect(readCached("tiny", pieceKey("a"))).toBeNull();
  expect(pieceFromList("a")?.found?.piece.folderId).toBe("moved");
  answer();
  await move;
  await expect(list).rejects.toThrow("offline");
  expect(pieceFromList("b")?.found?.piece.folderId).toBe("moved");
});

it("a late bulk refusal rolls back unchanged lists and leaves newer edits alone", async () => {
  const filtered = finalsKey("lib", "col_f", { color: ["blue"] });
  const original = readCached("tiny", finalsKey("lib", "col_f"));
  putCached("tiny", filtered, original);
  let refuse!: (error: Error) => void;
  const sent = changeFinals("lib", ["a", "b"], (ps) => ps.slice(2), () => new Promise<void>((_, reject) => (refuse = reject)));
  expect(names()).toEqual(["c"]);
  const newer = { pieces: [piece("d")], cards: [], workshop: {} };
  putCached("tiny", filtered, newer);
  refuse(new Error("No"));
  await expect(sent).rejects.toThrow("No");
  expect(names()).toEqual(["a", "b", "c"]);
  expect(readCached("tiny", filtered)).toBe(newer);
});
