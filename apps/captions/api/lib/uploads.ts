import type { Context } from "hono";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, statfs, truncate, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { requestBodyStream } from "./incoming";
import { reserveUpload, type ReserveQuota } from "./upload-reserve";

/**
 * Resumable chunked uploads (Video Notes, Review): the browser POSTs 16 MB
 * parts in parallel into `<dir>/<n>`, then `assembleParts` joins them.
 * `<dir>/state.json` holds what was promised at init.
 */

export const PART_SIZE = 16 * 1024 * 1024;
export const MAX_UPLOAD_BYTES = 100 * 1024 ** 3;

export const partCount = (total: number, partSize: number) =>
  Math.ceil(total / partSize);
const expectedPartSize = (total: number, partSize: number, n: number) => {
  const count = partCount(total, partSize);
  return n < count ? partSize : total - partSize * (count - 1);
};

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
      raw.total <= 0 ||
      !Number.isSafeInteger(raw?.partSize) ||
      raw.partSize <= 0 ||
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
    if (!/^\d+(?:\.tmp-|$)/.test(name)) continue;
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

/** Left in the upload's folder by the join (assembleParts): the state, so answers after the join still know the upload. */
const joinedPath = (dir: string) => path.join(dir, "joined.json");

export async function readJoinedState<T extends UploadState = UploadState>(dir: string): Promise<(T & { asset?: string }) | null> {
  try {
    return JSON.parse(await readFile(joinedPath(dir), "utf-8")) as T & { asset?: string };
  } catch {
    return null;
  }
}

/** The upload's state; `joined` when its parts were already joined (only joined.json is left). */
export async function readUploadOrJoined<T extends UploadState = UploadState>(
  dir: string,
): Promise<{ state: T & { asset?: string }; joined: boolean } | null> {
  const state = await readUploadState<T>(dir);
  if (state) return { state, joined: false };
  const done = await readJoinedState<T>(dir);
  return done ? { state: done, joined: true } : null;
}

/** Records on a joined upload which record its parts became, so a /complete again answers with that record. */
export async function recordJoined(dir: string, asset: string): Promise<void> {
  const done = await readJoinedState(dir);
  if (done) await writeFile(joinedPath(dir), JSON.stringify({ ...done, asset }));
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

/** GET <dir>/parts: what a browser resuming this upload can skip. Same owner rule as receivePart. Joined: every part is in. */
export async function partsStatus(
  c: Context,
  dir: string,
  user: { username: string; role: string },
): Promise<Response> {
  const found = await readUploadOrJoined(dir);
  if (!found || (found.state.owner !== user.username && user.role !== "admin")) {
    return c.json({ error: "Not found" }, 404);
  }
  const { state, joined } = found;
  const parts = joined
    ? Array.from({ length: partCount(state.total, state.partSize) }, (_, i) => i + 1)
    : await receivedParts(dir, state);
  return c.json({ partSize: state.partSize, parts });
}

export interface UploadBodyOptions {
  expectedBytes?: number;
  maxBytes?: number;
  onChunk?: (bytes: number) => void;
}

export class UploadBoundsError extends Error {
  status: 400 | 413;
  code: "invalid" | "too_large";
  constructor(message: string, status: 400 | 413, code: "invalid" | "too_large") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export type ProgressiveReserveResult =
  | { ok: true; onChunk: (bytes: number) => void; release: () => void }
  | { ok: false; reason: "disk_reserve" | "max_files" | "max_bytes" };

/**
 * Reserves `bytes` on `diskKey` upfront and releases completed slices (>= 1 MiB) as chunks flush to disk,
 * holding the final slice until `release()` so `statfs` and in-flight reservations never double-count.
 */
export function reserveProgressive(req: {
  diskKey: string;
  bytes: number;
  freeBytes: number;
  quota?: ReserveQuota;
}): ProgressiveReserveResult {
  let quotaRelease: (() => void) | undefined;
  if (req.quota) {
    const q = reserveUpload({
      diskKey: path.join(req.diskKey, ".__quota__"),
      bytes: req.bytes,
      freeBytes: Number.MAX_SAFE_INTEGER,
      quota: req.quota,
    });
    if (!q.ok) return q;
    quotaRelease = q.release;
  }
  const sliceSize = Math.max(1024 * 1024, Math.ceil(req.bytes / 512));
  const slices: Array<{ bytes: number; release: () => void }> = [];
  let remaining = req.bytes;
  while (remaining > 0 || slices.length === 0) {
    const chunk = slices.length === 0 && remaining === 0 ? 0 : Math.min(sliceSize, remaining);
    const r = reserveUpload({ diskKey: req.diskKey, bytes: chunk, freeBytes: req.freeBytes });
    if (!r.ok) {
      for (const s of slices) s.release();
      quotaRelease?.();
      return r;
    }
    slices.push({ bytes: chunk, release: r.release });
    remaining -= chunk;
    if (remaining <= 0) break;
  }
  let progressed = 0;
  let releasedBytes = 0;
  let idx = 0;
  let allReleased = false;
  return {
    ok: true,
    onChunk(n: number) {
      if (allReleased || n <= 0) return;
      progressed += n;
      while (idx < slices.length - 1 && progressed >= releasedBytes + slices[idx]!.bytes) {
        slices[idx]!.release();
        releasedBytes += slices[idx]!.bytes;
        idx++;
      }
    },
    release() {
      if (allReleased) return;
      allReleased = true;
      while (idx < slices.length) {
        slices[idx]!.release();
        idx++;
      }
      quotaRelease?.();
    },
  };
}

export async function writeBody(c: Context, dest: string, opts?: UploadBodyOptions) {
  const cap = Math.min(opts?.maxBytes ?? Infinity, opts?.expectedBytes ?? Infinity);
  let written = 0;
  const meter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      written += chunk.length;
      if (written > cap) {
        cb(new UploadBoundsError("Upload exceeds declared size", 413, "too_large"));
        return;
      }
      opts?.onChunk?.(chunk.length);
      cb(null, chunk);
    },
  });
  try {
    await pipeline(
      requestBodyStream(c),
      meter,
      createWriteStream(dest, { highWaterMark: 1024 * 1024 }),
    );
  } catch (e) {
    await rm(dest, { force: true }).catch(() => {});
    throw e;
  }
  if (opts?.expectedBytes !== undefined && written !== opts.expectedBytes) {
    await rm(dest, { force: true }).catch(() => {});
    throw new UploadBoundsError("Part length mismatch", 400, "invalid");
  }
}

function defaultDiskKey(target: string): string {
  const dataRoot = path.resolve(process.env.DATA_DIR || path.join(homedir(), ".caption-studio"));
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
  const found = await readUploadOrJoined(dir);
  if (!found) return c.json({ error: "No upload in progress" }, 409);
  const { state, joined } = found;
  if (state.owner !== user.username && user.role !== "admin") {
    return c.json({ error: "Not found" }, 404);
  }
  if (state.total <= 0 || state.partSize <= 0) {
    return c.json({ error: "Invalid upload range" }, 400);
  }
  const count = partCount(state.total, state.partSize);
  if (partNumber > count) {
    return c.json({ error: "Invalid part" }, 400);
  }
  // a part sent again after the join (its answer was lost): nothing is left to take, so it is answered as taken
  if (joined) {
    await c.req.raw.body?.cancel().catch(() => {});
    return c.json({ ok: true, partNumber, size: expectedPartSize(state.total, state.partSize, partNumber) });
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
  const key = diskKey || defaultDiskKey(dir);
  const free = await freeBytes(key).catch(() => freeBytes(dir));
  // held while the part's bytes stream in: parallel parts can't all pass the same free-space check. Free space is
  // read from the disk, so bytes already written by this upload are not counted again here.
  const reserve = reserveUpload({ diskKey: key, bytes: contentLength, freeBytes: free });
  if (!reserve.ok) {
    return c.json({ error: "Not enough free disk space for this upload", code: "disk_reserve" }, 507);
  }
  const finalPath = path.join(dir, String(partNumber));
  const tmpPath = `${finalPath}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await writeBody(c, tmpPath, { expectedBytes: contentLength });
    const written = (await stat(tmpPath)).size;
    if (written !== contentLength) {
      await rm(tmpPath, { force: true });
      return c.json({ error: "Part length mismatch" }, 400);
    }
    await rename(tmpPath, finalPath);
    return c.json({ ok: true, partNumber, size: written });
  } catch (e) {
    await rm(tmpPath, { force: true }).catch(() => {});
    if (e instanceof UploadBoundsError) {
      return c.json({ error: e.message, code: e.code }, e.status);
    }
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
    const reserve = reserveProgressive({ diskKey: key, bytes: state.total, freeBytes: free });
    if (!reserve.ok) {
      throw Object.assign(new Error("Not enough free disk space for this upload"), { status: 507 as const, code: "disk_reserve" as const });
    }
    const tmp = `${dest}.assemble-${process.pid}-${randomUUID()}`;
    const out = createWriteStream(tmp, { highWaterMark: 1024 * 1024 });
    try {
      for (let n = 1; n <= count; n++) {
        const meter = new Transform({
          transform(chunk: Buffer, _enc, cb) {
            reserve.onChunk(chunk.length);
            cb(null, chunk);
          },
        });
        await pipeline(createReadStream(path.join(dir, String(n))), meter, out, {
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
  // the parts go; the state stays (joined.json) so a browser resuming after the join is still answered
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    await rm(path.join(dir, name), { recursive: true, force: true }).catch(() => {});
  }
  await writeFile(joinedPath(dir), JSON.stringify(state));
}

/**
 * Offset uploads (the Media Library, api/library/routes.ts): the client sends `Upload-Offset` and the body
 * from there, and the file on disk is the truth for where that is. Review and Video Notes above use parts.
 */

/** Appends the request body to `file` (created if missing). */
export async function appendBody(c: Context, file: string, opts?: UploadBodyOptions): Promise<void> {
  const before = (await stat(file).catch(() => null))?.size ?? 0;
  const cap = Math.min(opts?.maxBytes ?? Infinity, opts?.expectedBytes ?? Infinity);
  let written = 0;
  const meter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      written += chunk.length;
      if (written > cap) {
        cb(new UploadBoundsError("Past the declared size", 413, "too_large"));
        return;
      }
      opts?.onChunk?.(chunk.length);
      cb(null, chunk);
    },
  });
  try {
    await pipeline(requestBodyStream(c), meter, createWriteStream(file, { flags: "a", highWaterMark: 1024 * 1024 }));
  } catch (e) {
    if (e instanceof UploadBoundsError && (await stat(file).catch(() => null))) {
      await truncate(file, before).catch(() => {});
    }
    throw e;
  }
  if (opts?.expectedBytes !== undefined && written !== opts.expectedBytes) {
    if (await stat(file).catch(() => null)) {
      await truncate(file, before).catch(() => {});
    }
    throw new UploadBoundsError("Body shorter than Content-Length", 400, "invalid");
  }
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
