// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { expect, it, vi } from "vitest";
import type { Collection, LibrarySummary, Piece } from "@contracts/library";
import { useAuth } from "@/lib/auth";
import { finalsKey, loadFinals, savedPieces, stacked } from "@/lib/finals-cache";
import { listPieces, mergePiece, restorePiece } from "@/lib/library";
import { refreshCached } from "@/lib/local-cache";
import { undoLatest } from "@/lib/undo";
import FinalsPage from "./FinalsPage";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/lib/sync", async (real) => ({ ...(await real<typeof import("@/lib/sync")>()), syncReady: async () => {} }));
vi.mock("@/lib/library", async (real) => ({
  ...(await real<typeof import("@/lib/library")>()),
  listLibraries: async () => [{ id: "lib", name: "Library" } as LibrarySummary],
  listCollections: async () => [{ id: "col_f", name: "Finals", kind: "finals" } as unknown as Collection],
  isFinals: () => true,
  listPieces: vi.fn(),
  listPieceFolders: async () => [],
  getWorkshopFinals: async () => ({}),
  cardsOfVersions: async () => [],
  mergePiece: vi.fn(),
  restorePiece: vi.fn(),
}));

const piece = (id: string): Piece => ({
  id,
  label: `Piece ${id}`,
  collectionId: "col_f",
  createdBy: "owner",
  items: [{ id: `i-${id}`, label: null, position: 1, winner: true, versionId: `v-${id}`, externalRef: null, postDescription: null, postings: [] }],
});
const settle = () => act(async () => void (await new Promise((done) => setTimeout(done, 30))));
const names = () => savedPieces("lib").map((p) => p.id);

it("a stack refused part way shows what the server did, with Undo for that part", async () => {
  useAuth.setState({ me: { username: "tiny", role: "admin" } as never });
  const before = [piece("a"), piece("b"), piece("d")];
  let server = before;
  vi.mocked(listPieces).mockImplementation(async () => server);
  vi.mocked(mergePiece).mockImplementation(async (_lib, into, from) => {
    if (from === "d") {
      await new Promise((done) => setTimeout(done, 10));
      throw new Error("A version is in both pieces");
    }
    server = stacked(into, [from])(server);
    // its change notice reads the list while the next one is on its way
    void refreshCached(finalsKey("lib", "col_f"), () => loadFinals("lib", "col_f"));
    return server[0]!;
  });
  vi.mocked(restorePiece).mockImplementation(async () => (server = before)[1]!);

  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <MemoryRouter initialEntries={["/finals"]}>
        <FinalsPage />
      </MemoryRouter>,
    ),
  );
  await settle();
  for (const id of ["a", "b", "d"]) act(() => host.querySelector<HTMLElement>(`[aria-label="Select Piece ${id}"]`)!.click());
  await act(async () => [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Stack")!.click());
  await settle();
  expect(names()).toEqual(["a", "d"]);

  await act(async () => void undoLatest());
  await settle();
  expect(vi.mocked(restorePiece).mock.calls.map(([, id]) => id)).toEqual(["b"]);
  expect(names()).toEqual(["a", "b", "d"]);
  act(() => root.unmount());
});
