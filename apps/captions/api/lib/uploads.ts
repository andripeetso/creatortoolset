import type { Context } from "hono";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { env } from "./env";
import { requestBodyStream } from "./incoming";
import { reserveUpload } from "./upload-reserve";

/**
 * Resumable chunked uploads (Video Notes, Review): the browser POSTs 16 MB
 * parts in parallel into `<dir>/<n>`, then `assembleParts` joins them.
 * `<dir>/state.json` holds what was promised at init.
 */

export const PART_SIZE = 16 * 1024 * 1024;
export const MAX_UPLOAD_BYTES = 100 * 1024 ** 3;

export const partCount = (total: number, partSize: number) =>
  Math.ceil(total / partSize);
const expectedPartSize = (total: number, partSize: number, n: number) =>
  Math.min(partSize, total - (n - 1) * partSize);

export interface UploadState {
  total: number;
  partSize: number;
  name: string;
  mime: string;
  owner: string;
}

const statePath = (dir: string) => path.join(dir, "state.json");

export async function startUpload<T extends UploadState>(
  dir: string,
  state: T,
): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(statePath(dir), JSON.stringify(state));
}

export async function readUploadState<T extends UploadState = UploadState>(
  dir: string,
): Promise<T | null> {
  try {
    const raw = JSON.parse(await readFile(statePath(dir), "utf-8"));
    if (
      !Number.isSafeInteger(raw?.total) ||
      !Number.isSafeInteger(raw?.partSize) ||
      typeof raw?.name !== "string" ||
      typeof raw?.mime !== "string" ||
      typeof raw?.owner !== "string"
    ) {
      return null;
    }
    return raw as T;
  } catch {
    return null;
  }
}

const SKIP_PENDING_DIRS = new Set(["frames", "thumbs", "refs", "trash", "links", "notifications"]);

async function pendingBytesInStateDir(dir: string): Promise<number | null> {
  const state = await readUploadState(dir);
  if (!state) return null;
  const entries = await readdir(dir).catch(() => [] as string[]);
  let written = 0;
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const st = await stat(path.join(dir, name)).catch(() => null);
    if (st?.isFile()) written += st.size;
  }
  return Math.max(0, state.total - written);
}

/** Remaining bytes promised by in-progress multi-part uploads under `uploadsRoot` (`state.json` total minus already-written parts). */
export async function pendingUploadBytes(uploadsRoot: string): Promise<number> {
  const direct = await pendingBytesInStateDir(uploadsRoot);
  if (direct !== null) return direct;
  const isAssistantRoot = path.basename(uploadsRoot) === "files" && path.basename(path.dirname(uploadsRoot)) === "assistant";
  const children = await readdir(uploadsRoot, { withFileTypes: true }).catch(() => []);
  let total = 0;
  for (const child of children) {
    if (!child.isDirectory() || (!isAssistantRoot && SKIP_PENDING_DIRS.has(child.name))) continue;
    const childDir = path.join(uploadsRoot, child.name);
    const childEntries = await readdir(childDir, { withFileTypes: true }).catch(() => []);
    if (childEntries.some((e) => !e.isDirectory() && e.name === "state.json")) {
      total += (await pendingBytesInStateDir(childDir)) ?? 0;
      continue;
    }
    if (childEntries.some((e) => e.isDirectory() && e.name === "upload.parts")) {
      total += (await pendingBytesInStateDir(path.join(childDir, "upload.parts"))) ?? 0;
      continue;
    }
    if (childEntries.some((e) => e.isDirectory() && e.name === "parts")) {
      total += (await pendingBytesInStateDir(path.join(childDir, "parts"))) ?? 0;
      continue;
    }
    if (childEntries.some((e) => !e.isDirectory() && (e.name === "meta.json" || e.name === "recording"))) {
      continue;
    }
    // <user>/<id>/parts/state.json (e.g. assistant/files)
    for (const grand of childEntries) {
      if (!grand.isDirectory() || SKIP_PENDING_DIRS.has(grand.name)) continue;
      total += (await pendingBytesInStateDir(path.join(childDir, grand.name, "parts"))) ?? 0;
    }
  }
  return total;
}

/** Parts already stored whole: a browser resuming an upload skips them. */
export async function receivedParts(dir: string, state: UploadState): Promise<number[]> {
  const count = partCount(state.total, state.partSize);
  const sizes = await Promise.all(
    Array.from({ length: count }, (_, i) =>
      stat(path.join(dir, String(i + 1))).then((s) => s.size, () => -1),
    ),
  );
  return sizes.flatMap((size, i) =>
    size === expectedPartSize(state.total, state.partSize, i + 1) ? [i + 1] : [],
  );
}

/** GET <dir>/parts: what a browser resuming this upload can skip. Same owner rule as receivePart. */
export async function partsStatus(
  c: Context,
  dir: string,
  user: { username: string; role: string },
): Promise<Response> {
  const state = await readUploadState(dir);
  if (!state || (state.owner !== user.username && user.role !== "admin")) {
    return c.json({ error: "Not found" }, 404);
  }
  return c.json({ partSize: state.partSize, parts: await receivedParts(dir, state) });
}

export async function writeBody(c: Context, dest: string) {
  await pipeline(
    requestBodyStream(c),
    createWriteStream(dest, { highWaterMark: 1024 * 1024 }),
  );
}

function defaultDiskKey(target: string): string {
  const dataRoot = path.resolve(env.dataDir);
  const resolved = path.resolve(target);
  const rel = path.relative(dataRoot, resolved);
  if (!rel.startsWith("..") && !path.isAbsolute(rel)) return dataRoot;
  return resolved;
}

/** POST <dir>/parts/:partNumber — the caller has checked the id. `fromState`: the sizes come from the upload, not the headers. */
export async function receivePart(
  c: Context,
  dir: string,
  user: { username: string; role: string },
  fromState = false,
  diskKey?: string,
): Promise<Response> {
  const partNumber = Number(c.req.param("partNumber"));
  if (!Number.isSafeInteger(partNumber) || partNumber < 1 || partNumber > 10_000) {
    return c.json({ error: "Invalid part" }, 400);
  }
  const state = await readUploadState(dir);
  if (!state) return c.json({ error: "No upload in progress" }, 409);
  if (state.owner !== user.username && user.role !== "admin") {
    return c.json({ error: "Not found" }, 404);
  }
  const total = fromState ? state.total : Number(c.req.header("upload-length"));
  const partSize = fromState ? state.partSize : Number(c.req.header("upload-part-size"));
  const contentLength = Number(c.req.header("content-length"));
  if (
    total !== state.total ||
    partSize !== state.partSize ||
    !Number.isSafeInteger(contentLength) ||
    contentLength !== expectedPartSize(state.total, state.partSize, partNumber)
  ) {
    return c.json({ error: "Invalid upload range" }, 400);
  }
  if (partNumber > partCount(state.total, state.partSize)) {
    return c.json({ error: "Invalid part" }, 400);
  }
  const key = diskKey || defaultDiskKey(dir);
  const free = await freeBytes(key).catch(() => freeBytes(dir));
  const reserve = reserveUpload({ diskKey: key, bytes: contentLength, freeBytes: free });
  if (!reserve.ok) {
    return c.json({ error: "Not enough free disk space for this upload", code: "disk_reserve" }, 507);
  }
  const finalPath = path.join(dir, String(partNumber));
  const tmpPath = `${finalPath}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await writeBody(c, tmpPath);
    const written = (await stat(tmpPath)).size;
    if (written !== contentLength) {
      await rm(tmpPath, { force: true });
      return c.json({ error: "Part length mismatch" }, 400);
    }
    await rename(tmpPath, finalPath);
    return c.json({ ok: true, partNumber, size: written });
  } catch (e) {
    await rm(tmpPath, { force: true }).catch(() => {});
    return c.json({ error: e instanceof Error ? e.message : String(e) }, 500);
  } finally {
    reserve.release();
  }
}

/** Join every part into `dest`, then remove `dir`. */
export async function assembleParts(
  dir: string,
  dest: string,
  state: UploadState,
  diskKey?: string,
): Promise<void> {
  const count = partCount(state.total, state.partSize);
  for (let n = 1; n <= count; n++) {
    const expected = expectedPartSize(state.total, state.partSize, n);
    const st = await stat(path.join(dir, String(n))).catch(() => null);
    if (!st || st.size !== expected) {
      throw new Error(`Part ${n} is missing or incomplete`);
    }
  }
  if (count === 1) {
    await rename(path.join(dir, "1"), dest);
  } else {
    const key = diskKey || defaultDiskKey(path.dirname(dest));
    const free = await freeBytes(key).catch(() => freeBytes(dir));
    const reserve = reserveUpload({ diskKey: key, bytes: state.total, freeBytes: free });
    if (!reserve.ok) {
      throw Object.assign(new Error("Not enough free disk space for this upload"), { status: 507 as const, code: "disk_reserve" as const });
    }
    const tmp = `${dest}.assemble-${process.pid}-${randomUUID()}`;
    const out = createWriteStream(tmp, { highWaterMark: 1024 * 1024 });
    try {
      for (let n = 1; n <= count; n++) {
        await pipeline(createReadStream(path.join(dir, String(n))), out, {
          end: false,
        });
      }
      await new Promise<void>((resolve, reject) =>
        out.end((error: Error | null | undefined) =>
          error ? reject(error) : resolve(),
        ),
      );
      if ((await stat(tmp)).size !== state.total) {
        throw new Error("Assembled size mismatch");
      }
      await rename(tmp, dest);
    } catch (e) {
      await rm(tmp, { force: true }).catch(() => {});
      throw e;
    } finally {
      reserve.release();
    }
  }
  await rm(dir, { recursive: true, force: true }).catch(() => {});
}

/**
 * Offset uploads (the Media Library, api/library/routes.ts): the client sends `Upload-Offset` and the body
 * from there, and the file on disk is the truth for where that is. Review and Video Notes above use parts.
 */

/** Appends the request body to `file` (created if missing). */
export async function appendBody(c: Context, file: string): Promise<void> {
  await pipeline(requestBodyStream(c), createWriteStream(file, { flags: "a", highWaterMark: 1024 * 1024 }));
}

export async function sha256File(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

/** Bytes a non-root user can still write to the disk holding `dir`. */
export async function freeBytes(dir: string): Promise<number> {
  const s = await statfs(dir);
  return Number(s.bavail) * Number(s.bsize);
}

/** Read per call (AGENTS: process.env at the point of use). */
export function gbSetting(name: string, fallback: number): number {
  const raw = process.env[name];
  const v = raw === undefined || raw.trim() === "" ? NaN : Number(raw);
  return Number.isFinite(v) && v >= 0 ? v : fallback;
}

/** True when a file of `size` (plus what open uploads still write, `pending`) would leave `free` bytes under LIBRARY_DISK_RESERVE_GB. */
export function shortOfReserve(free: number, size: number, pending = 0): boolean {
  return free - pending - size < gbSetting("LIBRARY_DISK_RESERVE_GB", 20) * 1024 ** 3;
}
