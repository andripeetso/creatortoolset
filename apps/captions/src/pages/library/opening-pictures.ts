import type { AssetPage, Collection, LibrarySummary } from "@contracts/library";
import { storedSort } from "@/components/browse/views";
import { readCached } from "@/lib/local-cache";
import { localThumb, localThumbsMark, openingCount } from "@/lib/local-thumbs";
import { foldersAt } from "./folders";
import { rollOfFolder } from "./moves";
import { SORT_IDS } from "./SortControls";
import { storedView } from "./views";

export const SORT_KEY = "library:sort";
export const initialSort = () => storedSort(SORT_KEY, SORT_IDS);
export const libraryPageKey = (id: string, query: object) =>
  `/api/library/${id}/assets?view=${encodeURIComponent(JSON.stringify(query))}`;

/** Read the same saved lists as the opening view. Folder pictures come first. No new list request
 * or separate copy of the media, and a change of account or workspace reads its own lists. */
export function openingPictures(user: string): string[] {
  if (!localThumbsMark()) return [];
  const id = readCached<LibrarySummary[]>(user, "/api/library")?.[0]?.id;
  if (!id) return [];
  const view = storedView();
  const sort = initialSort();
  const gallery = view === "gallery";
  // Some saved galleries start with all clips and others with folders and unfiled clips.
  const all = gallery ? readCached<AssetPage>(user, libraryPageKey(id, { facets: {}, sort })) : null;
  const page = all ?? readCached<AssetPage>(user, libraryPageKey(id, { facets: {}, unfiled: true, sort }));
  const folders = readCached<Collection[]>(user, `/api/library/${id}/collections`) ?? [];
  const covers = all || view === "list" ? [] : foldersAt(folders, null, "")
    .filter((c) => view !== "gallery" || (!c.tab && !rollOfFolder(c)))
    .flatMap((c) => c.covers ?? []);
  const clips = page?.items.flatMap((a) => a.thumbUrl ?? []) ?? [];
  const urls = new Set<string>();
  for (const src of [...covers, ...clips]) {
    const url = localThumb(src);
    if (url?.startsWith("ctlocal://thumb/")) urls.add(url);
    if (urls.size === openingCount(gallery)) break;
  }
  return [...urls];
}

/** Start decoding one screen while the app opens. Keep the image resources available to the page
 * until the account or workspace changes. A miss still goes through the card's regular fallback. */
export function prepareOpeningPictures(user: string) {
  const pictures = openingPictures(user).map((src) => {
    const img = new Image();
    img.fetchPriority = "low";
    img.decoding = "async";
    img.src = src;
    void img.decode?.().catch(() => {});
    return img;
  });
  return () => pictures.forEach((img) => img.removeAttribute("src"));
}
