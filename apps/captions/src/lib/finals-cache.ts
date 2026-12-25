import type { AssetCard, LibrarySummary, Piece, PieceFolder } from "@contracts/library";
import { useAuth } from "./auth";
import { cachedUrls, forgetCached, putCached, readCached, refreshCached } from "./local-cache";
import {
  cardsOfVersions,
  getWorkshopFinals,
  isFinals,
  listCollections,
  listLibraries,
  listPieceFolders,
  listPieces,
  pieceVersions,
  type WorkshopFinal,
} from "./library";

/**
 * Finals' saved lists (lib/local-cache), shared by the list and the piece window: a change shows in both at once, before
 * the server answers, and a piece opens from what the list already has.
 */
export type FinalsLists = { pieces: Piece[]; cards: AssetCard[]; workshop: Record<string, WorkshopFinal>; folders?: PieceFolder[] };
export type PieceView = { found: { library: LibrarySummary; piece: Piece } | null; cards: AssetCard[]; workshop: Record<string, WorkshopFinal> };

export const collectionsKey = (libraryId: string) => `/api/library/${libraryId}/collections`;
export const finalsKey = (libraryId: string, finalsId: string, facets: Record<string, string[]> = {}) =>
  `/api/library/${libraryId}/finals/${finalsId}?facets=${encodeURIComponent(JSON.stringify(facets))}`;
export const pieceKey = (pieceId: string) => `/api/library/finals-piece/${pieceId}`;

const LIST_KEY = /^\/api\/library\/([^/]+)\/finals\/[^/]+\?facets=/;
const user = () => useAuth.getState().me?.username;

/** The saved Finals lists of this window's workspace (one per facet pick), with their library. */
function savedLists(): { url: string; libraryId: string; lists: FinalsLists }[] {
  const me = user();
  return [...new Set(cachedUrls(me))].flatMap((url) => {
    const libraryId = LIST_KEY.exec(url)?.[1];
    const lists = libraryId ? readCached<FinalsLists>(me, url) : null;
    return libraryId && lists ? [{ url, libraryId, lists }] : [];
  });
}

const writing = new Set<Promise<unknown>>();

/** Reads the whole list. It waits for changes still on their way, so an answer from before one never draws over it. */
export async function loadFinals(libraryId: string, finalsId: string, facets: Record<string, string[]> = {}): Promise<FinalsLists> {
  while (writing.size) await Promise.allSettled([...writing]);
  const [pieces, workshop, folders] = await Promise.all([
    listPieces(libraryId, finalsId),
    getWorkshopFinals().catch((): Record<string, WorkshopFinal> => ({})),
    listPieceFolders(libraryId).catch((): PieceFolder[] => []),
  ]);
  const next: FinalsLists = { pieces, cards: await cardsOfVersions(libraryId, pieceVersions(pieces), { facets }), workshop, folders };
  // nothing new: the same object, so not one card is drawn again (the library says "changed" for much that is not Finals)
  const had = readCached<FinalsLists>(user(), finalsKey(libraryId, finalsId, facets));
  return had && JSON.stringify(had) === JSON.stringify(next) ? had : next;
}

/** Changes the pieces in the saved lists now; returns how to take that back (a list that changed since is left as it is). */
export function patchFinals(libraryId: string, change: (pieces: Piece[]) => Piece[]): () => void {
  const me = user();
  const did = savedLists()
    .filter((l) => l.libraryId === libraryId)
    .map(({ url, lists }) => {
      const next = { ...lists, pieces: change(lists.pieces) };
      putCached(me, url, next);
      return { url, lists, next };
    });
  return () => {
    for (const d of did) if (readCached(me, d.url) === d.next) putCached(me, d.url, d.lists);
  };
}

/** Shows a change to the pieces `ids` at once and sends it; a refusal takes it back and is thrown. */
export async function changeFinals<T>(libraryId: string, ids: string[], change: (pieces: Piece[]) => Piece[], send: () => Promise<T>): Promise<T> {
  const back = patchFinals(libraryId, change);
  for (const id of ids) forgetCached(pieceKey(id)); // its window opens from the list again, not from a copy saved before this
  const sent = send();
  writing.add(sent);
  try {
    return await sent;
  } catch (e) {
    back();
    throw e;
  } finally {
    writing.delete(sent);
  }
}

export const replaced = (next: Piece) => (pieces: Piece[]) => pieces.map((p) => (p.id === next.id ? { ...p, ...next } : p));

/** `from`'s versions join `into`, last and with no winner among them (as the server's joinPieces). */
export const stacked = (into: string, from: string[]) => (pieces: Piece[]) => {
  const moved = from.flatMap((id) => pieces.find((p) => p.id === id)?.items ?? []);
  return pieces
    .filter((p) => !from.includes(p.id))
    .map((p) => (p.id === into ? { ...p, items: [...p.items, ...moved.map((i, n) => ({ ...i, winner: false, position: p.items.length + n + 1 }))] } : p));
};

/** Puts pieces back as they were in `before`, each in its old place. */
export const restored = (before: Piece[], ids: string[]) => (pieces: Piece[]) => {
  const out = [...pieces];
  for (const id of ids) {
    const at = before.findIndex((p) => p.id === id);
    if (at < 0) continue;
    const now = out.findIndex((p) => p.id === id);
    if (now >= 0) out[now] = before[at]!;
    else out.splice(at, 0, before[at]!);
  }
  return out;
};

/** A piece's cover picture: the one it was given, else its winner's (else its first version's) frame. */
export const coverOf = (piece: Piece) => {
  const v = (piece.items.find((i) => i.winner) ?? piece.items[0])?.versionId;
  return piece.coverUrl ?? (v ? `/api/library/media/${v}/thumb` : undefined);
};

/** The Finals pieces saved here for this library, [] when its list was never read. */
export const savedPieces = (libraryId: string): Piece[] => savedLists().find((l) => l.libraryId === libraryId)?.lists.pieces ?? [];

/** A piece as the list has it, so its window paints at once; the window's own read follows. */
export function pieceFromList(pieceId: string): PieceView | null {
  const libraries = readCached<LibrarySummary[]>(user(), "/api/library") ?? [];
  for (const { libraryId, lists } of savedLists()) {
    const piece = lists.pieces.find((p) => p.id === pieceId);
    const library = libraries.find((l) => l.id === libraryId);
    if (!piece || !library) continue;
    const versions = new Set(pieceVersions([piece]));
    return {
      // the list does not say whether it may be changed: the server refuses a change that is not allowed
      found: { library, piece: { ...piece, writable: piece.writable ?? true } },
      cards: lists.cards.filter((c) => versions.has(c.versionId)),
      workshop: lists.workshop,
    };
  }
  return null;
}

/** Fills Finals before its first visit (lib/warm-cache). */
export async function warmFinals(): Promise<void> {
  const library = (await refreshCached("/api/library", listLibraries))?.[0];
  if (!library) return;
  const finals = (await refreshCached(collectionsKey(library.id), () => listCollections(library.id)))?.find(isFinals);
  if (finals) await refreshCached(finalsKey(library.id, finals.id), () => loadFinals(library.id, finals.id));
}
