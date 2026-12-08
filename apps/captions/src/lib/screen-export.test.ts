import { describe, expect, it, vi } from "vitest";
import { AppendOnlyStreamTarget, BufferTarget, StreamTarget, type StreamTargetChunk } from "mediabunny";
import { createExportTarget, exportBitrate, releaseExportBlob, type ExportStorage } from "./screen-export";

function makeFakeOpfs(opts: { initialFiles?: Record<string, Uint8Array>; withCreateWritable?: boolean; failGetDirectory?: boolean } = {}) {
  const files = new Map<string, Uint8Array>(Object.entries(opts.initialFiles ?? {}));
  const removed: string[] = [];
  const aborted: string[] = [];

  const dir = {
    async getDirectoryHandle() {
      return dir;
    },
    async getFileHandle(name: string) {
      if (!files.has(name)) files.set(name, new Uint8Array(0));
      const base = {
        async getFile() {
          const bytes = files.get(name) ?? new Uint8Array(0);
          return new File([bytes.slice()], name, { type: "" });
        },
      };
      if (opts.withCreateWritable === false) return base;
      return {
        ...base,
        async createWritable() {
          let buf = new Uint8Array(0);
          return new WritableStream<StreamTargetChunk>({
            write(chunk) {
              const end = chunk.position + chunk.data.byteLength;
              if (end > buf.byteLength) {
                const next = new Uint8Array(end);
                next.set(buf, 0);
                buf = next;
              }
              buf.set(chunk.data, chunk.position);
            },
            close() {
              files.set(name, buf);
            },
            abort() {
              aborted.push(name);
            },
          });
        },
      };
    },
    async removeEntry(name: string) {
      removed.push(name);
      files.delete(name);
    },
    async *keys() {
      for (const k of [...files.keys()]) yield k;
    },
  };

  const storage: ExportStorage = {
    async getDirectory() {
      if (opts.failGetDirectory) throw new Error("OPFS blocked");
      return dir;
    },
  };
  return { storage, files, removed, aborted };
}

describe("createExportTarget", () => {
  it("uses AppendOnlyStreamTarget when an append-only byte stream is supplied", async () => {
    const chunks: Uint8Array[] = [];
    const stream = new WritableStream<Uint8Array>({
      write(chunk) {
        chunks.push(chunk);
      },
    });
    const handle = await createExportTarget({ stream });
    expect(handle.mode).toBe("stream");
    expect(handle.target).toBeInstanceOf(AppendOnlyStreamTarget);
    const blob = await handle.result();
    expect(blob.type).toBe("video/mp4");
    expect(blob.size).toBe(0);
    await handle.cleanup();
  });

  it("uses StreamTarget when a seekable writable stream is supplied", async () => {
    const written: StreamTargetChunk[] = [];
    const writable = new WritableStream<StreamTargetChunk>({
      write(chunk) {
        written.push(chunk);
      },
    });
    const handle = await createExportTarget({ writable });
    expect(handle.mode).toBe("writable");
    expect(handle.target).toBeInstanceOf(StreamTarget);
    await handle.cleanup();
  });

  it("streams into an OPFS temp file via StreamTarget, sweeps stale files, and returns a disk-backed video/mp4 Blob", async () => {
    const now = 10_000_000;
    const stale = `export-${now - 2 * 60 * 60 * 1000}-old.mp4`;
    const recent = `export-${now - 5 * 60 * 1000}-new.mp4`;
    const { storage, files, removed } = makeFakeOpfs({
      initialFiles: { [stale]: new Uint8Array([1, 2]), [recent]: new Uint8Array([3, 4]) },
    });

    const handle = await createExportTarget({ storage, now: () => now });
    expect(handle.mode).toBe("opfs");
    expect(handle.target).toBeInstanceOf(StreamTarget);
    expect(removed).toContain(stale);
    expect(files.has(recent)).toBe(true);

    // Simulate Mediabunny writing bytes through StreamTarget internals
    const st = handle.target as unknown as {
      _start(): void;
      _write(data: Uint8Array, pos: number): void;
      _flush(): Promise<void>;
      _finalize(): Promise<void>;
    };
    st._start();
    st._write(new Uint8Array([10, 20, 30, 40]), 0);
    await st._flush();
    await st._finalize();

    const blob = await handle.result();
    expect(blob.type).toBe("video/mp4");
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(new Uint8Array([10, 20, 30, 40]));

    const tempNames = [...files.keys()].filter((k) => k !== recent);
    expect(tempNames).toHaveLength(1);
    await releaseExportBlob(blob);
    expect(files.has(tempNames[0]!)).toBe(false);
  });

  it("cleans up the OPFS temp file on error/abort and rejects empty outputs", async () => {
    const { storage, files, aborted } = makeFakeOpfs();
    const handle = await createExportTarget({ storage, now: () => 5_000_000 });
    expect(handle.mode).toBe("opfs");
    expect(files.size).toBe(1);

    await expect(handle.result()).rejects.toThrow("The video came out empty");
    await handle.cleanup();
    expect(aborted).toHaveLength(1);
    expect(files.size).toBe(0);
  });

  it("falls back cleanly to BufferTarget when OPFS is unavailable, lacks createWritable, or throws", async () => {
    const noStorage = await createExportTarget({ storage: null });
    expect(noStorage.mode).toBe("buffer");
    expect(noStorage.target).toBeInstanceOf(BufferTarget);
    await expect(noStorage.result()).rejects.toThrow("The video came out empty");

    const noWritable = makeFakeOpfs({ withCreateWritable: false });
    const fallback1 = await createExportTarget({ storage: noWritable.storage });
    expect(fallback1.mode).toBe("buffer");
    expect(noWritable.files.size).toBe(0); // cleaned up placeholder file

    const blocked = makeFakeOpfs({ failGetDirectory: true });
    const fallback2 = await createExportTarget({ storage: blocked.storage });
    expect(fallback2.mode).toBe("buffer");

    // Verify BufferTarget result produces a video/mp4 Blob once buffer is populated
    (fallback2.target as BufferTarget).buffer = new Uint8Array([1, 2, 3]).buffer;
    const blob = await fallback2.result();
    expect(blob.type).toBe("video/mp4");
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
  });
});

describe("exportBitrate", () => {
  it("scales bitrate with resolution, fps, quality, and custom Mbps", () => {
    expect(exportBitrate(1920, 1080, 60, "high")).toBe(1920 * 1080 * 8);
    expect(exportBitrate(1920, 1080, 30, "high")).toBe(Math.round(1920 * 1080 * 8 * 0.5));
    expect(exportBitrate(1920, 1080, 60, "custom", 20)).toBe(20_000_000);
    expect(exportBitrate(1920, 1080, 60, "custom", 0.1)).toBe(500_000);
    expect(vi.isMockFunction(exportBitrate)).toBe(false);
  });
});
