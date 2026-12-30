import { localMediaFiles } from "./local-files";
import { pathsInDrop } from "./onMac";
import { isLocalOnThisMac } from "./providers";
import type { ReviewVersion } from "./review";
import { droppedOnMac, importHash, macImports, pathsOnMac } from "./thisMac";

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

const key = (id: string) => `review-original:${id}`;

// The server may still be processing the upload. Remember only a candidate path.
// A later open checks it against the library's full hash for this exact version.
export async function rememberUpload(file: File, version: ReviewVersion) {
  const path = await selections.get(file);
  if (!path || !version.versionId || file.size !== version.bytes) return;
  try { localStorage.setItem(key(version.versionId), path); } catch { /* storage disabled */ }
}

export async function reconnectOriginal(file: File, version: ReviewVersion) {
  if (!version.sha256 || !version.versionId || version.playBytes || file.size !== version.bytes) return;
  captureReviewFiles([file]);
  const path = await selections.get(file);
  if (!path || (await importHash([path], true))[path] !== version.sha256) return;
  await rememberUpload(file, version);
  // A new pick should retry the access check even when the same drive just came back.
  return { path, bytes: file.size, selection: crypto.randomUUID() };
}

export function uploadedPath(versionId: string) {
  if (!localMediaFiles() || !macImports()) return;
  try {
    const path = localStorage.getItem(key(versionId));
    if (path?.startsWith("/")) return path;
  } catch {
    // Storage disabled. A render on this Mac may still be available.
  }
}

export function originalPath(v?: ReviewVersion) {
  // A playback copy means the original format needed conversion for this player.
  if (!v || v.removed || v.playBytes) return;
  const uploaded = v.versionId && uploadedPath(v.versionId);
  if (uploaded) return uploaded;
  return isLocalOnThisMac(v) ? v.local : undefined;
}

export function reviewOriginal(v?: ReviewVersion) {
  const path = originalPath(v);
  if (!v || !path) return;
  if (v.sha256 && macImports()) return { path, bytes: v.bytes, sha256: v.sha256 };
  // Only a render identified by the server can use the legacy size check.
  if (path === v.local && isLocalOnThisMac(v)) return { path, bytes: v.bytes };
}
