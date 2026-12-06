import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { createReadStream } from "node:fs";
import { open, rm, stat, utimes } from "node:fs/promises";
import type { Readable } from "node:stream";
import { attachment } from "../../lib/send-file";
import { cachedPath, saveToCache } from "./cache";
import { keyParts, type BlobStore, type DirectUpload } from "./types";

/** Where an S3-compatible bucket is and how to sign in to it (any provider that speaks S3). */
export interface S3Place {
  endpoint: string;
  region: string;
  bucket: string;
  pathStyle: boolean;
  accessKey: string;
  secretKey: string;
}

export const s3Client = (p: S3Place) =>
  new S3Client({
    endpoint: p.endpoint || undefined, // empty: Amazon, found by region
    region: p.region || "us-east-1",
    forcePathStyle: p.pathStyle,
    credentials: { accessKeyId: p.accessKey, secretAccessKey: p.secretKey },
  });

const MiB = 1024 ** 2;
/** S3's limit on parts in one multipart upload. */
const MAX_PARTS = 10_000;
/** How long a presigned part URL works. A large upload on a slow link runs for hours; SigV4 allows up to 7 days. */
const DIRECT_URL_SECONDS = 6 * 3600;
const notFound = (e: unknown) => {
  const x = e as { name?: string; $metadata?: { httpStatusCode?: number } };
  return x?.name === "NotFound" || x?.name === "NoSuchKey" || x?.$metadata?.httpStatusCode === 404;
};

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const NON_RETRYABLE_STATUS = new Set([400, 401, 403, 404, 405, 422]);
const isRetryableS3Error = (e: unknown): boolean => {
  const x = e as { $metadata?: { httpStatusCode?: number } };
  const status = x?.$metadata?.httpStatusCode;
  if (typeof status === "number" && NON_RETRYABLE_STATUS.has(status)) return false;
  return true;
};

/**
 * Blobs in an S3-compatible bucket, under the same keys as on disk. `put` uploads the file and removes it (the local
 * store moves it, callers rely on the file being gone). Playback is a presigned GET. `localCopy` downloads into
 * `cacheDir` once and keeps the newest copies up to `cacheBytes`.
 */
export function s3Blobs(
  client: S3Client,
  bucket: string,
  cacheDir: string,
  opts: { cacheBytes: number; partBytes?: number; concurrency?: number; maxRetries?: number; retryBaseMs?: number },
): BlobStore {
  const partBytes = opts.partBytes ?? 64 * MiB; // a single PUT tops out at 5 GB; anything over a part goes multipart
  const concurrency = Math.max(1, opts.concurrency ?? 4);
  const maxRetries = Math.max(0, opts.maxRetries ?? 3);
  const retryBaseMs = Math.max(0, opts.retryBaseMs ?? 250);
  const cached = (key: string) => cachedPath(cacheDir, key);

  async function uploadPartWithRetry(
    key: string,
    uploadId: string,
    partNumber: number,
    buf: Buffer,
  ): Promise<{ PartNumber: number; ETag?: string }> {
    let lastErr: unknown;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const { ETag } = await client.send(
          new UploadPartCommand({ Bucket: bucket, Key: key, UploadId: uploadId, PartNumber: partNumber, Body: buf }),
        );
        return { PartNumber: partNumber, ETag };
      } catch (e) {
        lastErr = e;
        if (attempt >= maxRetries || !isRetryableS3Error(e)) throw e;
        if (retryBaseMs > 0) await sleep(retryBaseMs * 2 ** attempt);
      }
    }
    throw lastErr;
  }

  async function multipart(key: string, file: string, size: number, contentType?: string): Promise<void> {
    const { UploadId } = await client.send(new CreateMultipartUploadCommand({ Bucket: bucket, Key: key, ContentType: contentType }));
    if (!UploadId) throw new Error("The bucket did not start the upload");
    const fh = await open(file, "r");
    try {
      const effectivePartBytes = Math.max(partBytes, Math.ceil(size / MAX_PARTS));
      const totalParts = Math.max(1, Math.ceil(size / effectivePartBytes));
      const parts = new Array<{ PartNumber: number; ETag?: string }>(totalParts);
      let nextIdx = 0;
      let firstError: unknown = null;

      const worker = async () => {
        while (!firstError) {
          const idx = nextIdx++;
          if (idx >= totalParts) return;
          const at = idx * effectivePartBytes;
          const len = Math.min(effectivePartBytes, size - at);
          const buf = Buffer.alloc(len);
          try {
            if ((await fh.read(buf, 0, len, at)).bytesRead !== len) {
              throw new Error("The file changed while it was uploading");
            }
            if (firstError) return;
            parts[idx] = await uploadPartWithRetry(key, UploadId, idx + 1, buf);
          } catch (e) {
            firstError ??= e;
            return;
          }
        }
      };

      const workerCount = Math.min(concurrency, totalParts);
      await Promise.all(Array.from({ length: workerCount }, () => worker()));
      if (firstError) throw firstError;

      await client.send(new CompleteMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId, MultipartUpload: { Parts: parts } }));
    } catch (e) {
      await client.send(new AbortMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId })).catch(() => {});
      throw e;
    } finally {
      await fh.close();
    }
  }

  return {
    kind: "s3",
    caps: { signedUrls: true, localPaths: false },
    direct: {
      // the browser PUTs each part to its presigned URL; complete and abort are the server's two calls after that
      async start(key, size, o) {
        keyParts(key);
        const { UploadId } = await client.send(new CreateMultipartUploadCommand({ Bucket: bucket, Key: key, ContentType: o?.contentType }));
        if (!UploadId) throw new Error("The bucket did not start the upload");
        const partSize = Math.max(partBytes, Math.ceil(size / MAX_PARTS));
        const count = Math.max(1, Math.ceil(size / partSize));
        const urls = await Promise.all(
          Array.from({ length: count }, (_, i) =>
            getSignedUrl(client, new UploadPartCommand({ Bucket: bucket, Key: key, UploadId, PartNumber: i + 1 }), { expiresIn: DIRECT_URL_SECONDS }),
          ),
        );
        return { uploadId: UploadId, partSize, urls };
      },
      async complete(key, uploadId, parts) {
        keyParts(key);
        await client.send(
          new CompleteMultipartUploadCommand({
            Bucket: bucket,
            Key: key,
            UploadId: uploadId,
            MultipartUpload: { Parts: parts.map((p) => ({ PartNumber: p.number, ETag: p.etag })) },
          }),
        );
      },
      async abort(key, uploadId) {
        keyParts(key);
        await client.send(new AbortMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId: uploadId })).catch(() => {});
      },
    } satisfies DirectUpload,
    async put(key, file, o) {
      keyParts(key);
      const { size } = await stat(file);
      if (size > partBytes) await multipart(key, file, size, o?.contentType);
      else {
        await client.send(
          new PutObjectCommand({ Bucket: bucket, Key: key, Body: createReadStream(file), ContentLength: size, ContentType: o?.contentType }),
        );
      }
      await rm(cached(key), { force: true }); // an overwritten key must not serve the old bytes from the cache
      await rm(file, { force: true });
      return { bytes: size };
    },
    async stat(key) {
      keyParts(key);
      try {
        const r = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
        return { bytes: r.ContentLength ?? 0 };
      } catch (e) {
        if (notFound(e)) return null;
        throw e;
      }
    },
    async delete(key) {
      keyParts(key);
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
      await rm(cached(key), { force: true });
    },
    async localCopy(key) {
      const p = cached(key);
      const now = new Date();
      if (await utimes(p, now, now).then(() => true, () => false)) return p; // a hit counts as a use
      const r = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      if (!r.Body) throw new Error(`Empty blob: ${key}`);
      await saveToCache(cacheDir, p, r.Body as Readable, opts.cacheBytes);
      return p;
    },
    async locate(key, ttlSeconds, o) {
      keyParts(key);
      const cmd = new GetObjectCommand({
        Bucket: bucket,
        Key: key,
        ResponseContentType: o?.contentType,
        ResponseContentDisposition: o?.download ? attachment(o.download) : undefined,
      });
      return { kind: "url", url: await getSignedUrl(client, cmd, { expiresIn: ttlSeconds }) };
    },
  };
}
