import type { Collection } from "@contracts/library";
import { folderOptions, folderPath } from "@/components/browse/browse";
import { byName, matches } from "@/components/browse/views";
import { rollOfFolder } from "./moves";

/**
 * The Media Library's folders are its collections (api/library/collections.ts): a plain one holds clips, a saved
 * search (kind "smart") runs its query when opened. Finals is its own tool and is left out before these run.
 */

/** A folder clips go in: a plain collection. A saved search takes none (dropping on it would change the clip itself). */
export const holdsClips = (c: Collection) => c.kind === "manual";

/** Only a clip in a specific folder can move out of it (the Top level destination). */
export const folderAction = (destinations: { id: string | null }[]) =>
  destinations.some((f) => f.id === null) ? "Move to" : "Add to folder";

/** An automatic shoot can outlive its last visible clip. Keep the record for restores and direct links. */
export function browsableFolders(all: Collection[]): Collection[] {
  const parents = new Set(all.map((c) => c.parentId));
  return all.filter((c) => !c.shoot || c.count !== 0 || c.tab || parents.has(c.id));
}

/** The page's address for a folder (null: the top). */
export const folderTo = (id: string | null) => (id ? `/library?f=${encodeURIComponent(id)}` : "/library");

/**
 * The in-app link to one clip, for people who can open the library: `/library?clip=<assetId>`, and `&library=<libraryId>`
 * for a library that is not the account's first (pass null or leave it out for the first). Opening it opens the clip.
 */
export const clipHref = (libraryId: string | null | undefined, assetId: string) =>
  `/library?clip=${encodeURIComponent(assetId)}${libraryId ? `&library=${encodeURIComponent(libraryId)}` : ""}`;

/** Share one parent index and the answers for common ancestors across all matches in this search. */
function inFolder(all: Collection[], open: string) {
  const parents = new Map(all.map((f) => [f.id, f.parentId]));
  const inside = new Map<string, boolean>([[open, parents.has(open)]]);
  return (id: string) => {
    const path: string[] = [];
    let current: string | null | undefined = id;
    while (current && !inside.has(current)) {
      // A cycle that comes back here without reaching the open folder is outside it.
      inside.set(current, false);
      path.push(current);
      current = parents.get(current);
    }
    if (!current || !inside.get(current)) return false;
    for (const step of path) inside.set(step, true);
    return true;
  };
}

/**
 * The folders on screen in the folder `open` (null: the top): the ones in it, or while searching every one below it whose
 * name matches. Folders first, then saved searches, each A to Z. A folder whose parent is gone shows at the top.
 */
export function foldersAt(all: Collection[], open: string | null, q: string): Collection[] {
  let here: Collection[];
  if (q.trim()) {
    const inScope = open ? inFolder(all, open) : null;
    here = all.filter((f) => f.id !== open && matches(q, f.name) && (!inScope || inScope(f.id)));
  } else {
    const ids = new Set(all.map((f) => f.id));
    const parentOf = (f: Collection) => (f.parentId && ids.has(f.parentId) ? f.parentId : null);
    here = all.filter((f) => parentOf(f) === open);
  }
  return here.sort((a, b) => Number(a.kind === "smart") - Number(b.kind === "smart") || byName(a, b));
}

/** Clips moved from the folder `from` (null: the top) to `to`: put in `to`, then taken out of `from`. Nothing for the same place. */
export function moveSteps(from: string | null, to: string | null): { add?: string; remove?: string } {
  if (from === to) return {};
  return { ...(to ? { add: to } : {}), ...(from ? { remove: from } : {}) };
}

/** "Move to": the top (from inside a folder), then every folder clips go in, each under its parent; not the one they are in. */
export function moveOptions(all: Collection[], from: string | null): { id: string | null; name: string; depth: number }[] {
  const rolls = new Map(all.filter(rollOfFolder).map((c) => [c.id, c.name]));
  return [
    ...(from ? [{ id: null, name: "Top level", depth: 0 }] : []),
    ...folderOptions(all.filter(holdsClips))
      .filter((f) => f.id !== from)
      .map((f) => {
        // a folder inside the A-roll or B-roll folder (which takes no clips, so is not listed) says so
        const roll = f.parentId && rolls.get(f.parentId);
        return { id: f.id, name: roll ? `${roll} / ${f.name}` : f.name, depth: f.depth };
      }),
  ];
}

/** A folder folders go in: a plain one, or the A-roll or B-roll folder (its folders group the footage filed so). */
export const takesFolders = (c: Collection) => holdsClips(c) || !!rollOfFolder(c);

/** A folder's "Move to": the top (when it is inside one), then every folder that takes folders; never itself, one inside it or where it is. */
export function folderMoveOptions(all: Collection[], c: Collection): { id: string | null; name: string; depth: number }[] {
  return [
    ...(c.parentId ? [{ id: null, name: "Top level", depth: 0 }] : []),
    ...folderOptions(all.filter((x) => takesFolders(x) || x.id === c.id), c.id)
      .filter((f) => f.id !== c.parentId)
      .map((f) => ({ id: f.id, name: f.name, depth: f.depth })),
  ];
}

/** The way back up above the clips: the open folder and the ones above it, or the Trash. */
export const trailOf = (all: Collection[], open: string | null, trash: boolean): { id: string; name: string }[] =>
  trash ? [{ id: "trash", name: "Trash" }] : folderPath(all, open);
