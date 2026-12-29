import { localMediaFiles } from "./local-files";
import { pathsInDrop, quickPrint } from "./onMac";
import { isLocalOnThisMac } from "./providers";
import type { ReviewVersion } from "./review";
import { droppedOnMac, macImports, pathsOnMac } from "./thisMac";

// The next panel (even a timeline pick) replaces the selection. Capture it at the event,
// before a multi-file upload queues behind another video or waits in the dialog.
const selections = new WeakMap<File, Promise<string | undefined>>();
export function captureReviewFiles(files: File[], dropped = false) {
  if (!localMediaFiles() || !macImports()) return;
  const paths = dropped
    ? droppedOnMac().then((items) => pathsInDrop(files, items ?? []))
    : pathsOnMac(files, "picked");
  for (const file of files) selections.set(file, paths.then((map) => map.get(file), () => undefined));
}

export type ReviewOriginal = { path: string; bytes: number; quick: string };
const key = (id: string) => `review-original:${id}`;

// Keep the location on the Mac that supplied it. The version id follows the file through
// stack moves and is absent from share links. A reused filename alone never identifies a cut.
export async function rememberOriginal(file: File, version: ReviewVersion): Promise<ReviewOriginal | undefined> {
  if (!version.versionId || file.size !== version.bytes) return;
  const path = await selections.get(file);
  if (!path) return;
  const quick = await quickPrint(file);
  if (version.quick && version.quick !== quick) return;
  const original = { path, bytes: file.size, quick };
  try {
    localStorage.setItem(key(version.versionId), JSON.stringify(original));
  } catch {
    // Storage disabled: the current player can still use this selection.
  }
  return original;
}

export function reviewOriginal(v?: ReviewVersion) {
  if (!v || v.removed) return;
  if (v.local && isLocalOnThisMac(v)) return { path: v.local, bytes: v.bytes };
  if (!v.versionId || !localMediaFiles() || !macImports()) return;
  try {
    const entry: ReviewOriginal | null = JSON.parse(localStorage.getItem(key(v.versionId)) ?? "null");
    if (entry?.bytes === v.bytes && typeof entry.path === "string" && entry.quick && (!v.quick || entry.quick === v.quick)) return entry;
  } catch {
    // Fall back to the normal cache.
  }
}
