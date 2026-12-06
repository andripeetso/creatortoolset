import { randomUUID } from "node:crypto";
import { copyFile, lstat, mkdir, readlink, rename, rm, stat, symlink, unlink } from "node:fs/promises";
import path from "node:path";
import { keyParts, type BlobStore } from "./types";

/**
 * Moves `src` to `dst` atomically when on the same filesystem, falling back to copy + rename + unlink
 * when `rename` fails with `EXDEV` (cross-volume move). Preserves symlinks on `EXDEV` without copying targets.
 */
export async function moveFile(
  src: string,
  dst: string,
  ops: {
    rename?: (oldPath: string, newPath: string) => Promise<void>;
    copyFile?: (source: string, dest: string) => Promise<void>;
    unlink?: (filePath: string) => Promise<void>;
  } = {},
): Promise<void> {
  const doRename = ops.rename ?? rename;
  const doCopy = ops.copyFile ?? copyFile;
  const doUnlink = ops.unlink ?? unlink;
  try {
    await doRename(src, dst);
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code !== "EXDEV") throw e;
    const dstDir = path.dirname(dst);
    await mkdir(dstDir, { recursive: true });
    const tmp = path.join(dstDir, `.mv-${Date.now()}-${randomUUID()}`);
    try {
      const info = await lstat(src);
      if (info.isSymbolicLink()) {
        const target = await readlink(src);
        await symlink(target, tmp);
      } else {
        await doCopy(src, tmp);
      }
      // Same directory as `dst` (same volume), so real rename atomically replaces `dst` without EXDEV.
      await rename(tmp, dst);
    } catch (copyErr) {
      await rm(tmp, { force: true }).catch(() => {});
      throw copyErr;
    }
    await doUnlink(src);
  }
}

/** Blobs as plain files under `root` ($DATA_DIR/library/blobs in the server, see db.ts for the layout). */
export function localBlobs(root: string): BlobStore {
  const fileOf = (key: string): string => path.join(root, ...keyParts(key));
  const localCopy = async (key: string): Promise<string> => {
    const p = fileOf(key);
    await stat(p); // throws ENOENT when the blob is missing
    return p;
  };
  return {
    kind: "local",
    caps: { signedUrls: false, localPaths: true },
    async put(key, file) {
      const to = fileOf(key);
      await mkdir(path.dirname(to), { recursive: true });
      await moveFile(file, to); // atomic on one disk, EXDEV-safe across volumes
      return { bytes: (await stat(to)).size };
    },
    async stat(key) {
      try {
        return { bytes: (await stat(fileOf(key))).size };
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw e;
      }
    },
    delete: (key) => rm(fileOf(key), { force: true }),
    localCopy,
    async locate(key) {
      return { kind: "path", path: await localCopy(key) };
    },
  };
}
