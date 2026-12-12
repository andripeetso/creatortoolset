import { describe, expect, it, vi } from "vitest";
import { AppendOnlyStreamTarget, BufferTarget, StreamTarget, VideoSample, type StreamTargetChunk } from "mediabunny";
import { createExportTarget, exportBitrate, releaseExportBlob, writeScreenRange, type ExportStorage } from "./screen-export";

describe("still screens", () => {
  function picture(timestamp: number, duration: number) {
    return new VideoSample(new Uint8Array(16), { format: "RGBA", codedWidth: 2, codedHeight: 2, timestamp, duration });
  }

  it("keeps the picture and audio clock running through narration after the last screen update", async () => {
    async function* frames() {
      yield picture(1, 1.5);
      yield picture(2.5, 0.5);
    }
    const times: number[][] = [];
    await writeScreenRange(frames(), 2, 5.25, 2, async (frame, until) => {
      times.push([frame.timestamp, frame.duration, until]);
    });
    expect(times).toEqual([[0, 0.5, 2.5], [0.5, 0.5, 3], [1, 1, 4], [2, 1, 5], [3, 0.25, 5.25]]);
  });

  it("clips a long still to the kept range and releases it if writing stops", async () => {
    const frame = picture(1, 9);
    const close = vi.spyOn(frame, "close");
    async function* frames() { yield frame; }
    await expect(writeScreenRange(frames(), 4, 5, 1, async (sample, until) => {
      expect([sample.timestamp, sample.duration, until]).toEqual([3, 1, 5]);
      throw new Error("Cancelled");
    })).rejects.toThrow("Cancelled");
    expect(close).toHaveBeenCalledOnce();
  });
});

function makeFakeOpfs(opts: { initialFiles?: Record<string, Uint8Array>; withCreateWritable?: boolean; failGetDirectory?: boolean; ignoreSubarrayBounds?: boolean } = {}) {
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
              // WebKit bug simulation: write the entire backing ArrayBuffer instead of the Uint8Array view
              const src = opts.ignoreSubarrayBounds ? new Uint8Array(chunk.data.buffer) : chunk.data;
              const end = chunk.position + src.byteLength;
              if (end > buf.byteLength) {
                const next = new Uint8Array(end);
                next.set(buf, 0);
                buf = next;
              }
              buf.set(src, chunk.position);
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

  it("a sweep keeps the files this page still holds: the screen video waits while the camera renders past an hour", async () => {
    const { storage, files, removed } = makeFakeOpfs();
    const screen = await createExportTarget({ storage, now: () => 5_000_000 });
    const [screenName] = [...files.keys()];
    const camera = await createExportTarget({ storage, now: () => 5_000_000 + 2 * 60 * 60 * 1000 });
    expect(removed).not.toContain(screenName);
    expect(files.has(screenName!)).toBe(true);
    await screen.cleanup();
    await camera.cleanup();
    // released: the next sweep may take it
    files.set(screenName!, new Uint8Array(1));
    await createExportTarget({ storage, now: () => 5_000_000 + 2 * 60 * 60 * 1000 });
    expect(files.has(screenName!)).toBe(false);
  });

  it("slices subarray views so WebKit OPFS seek-back patches do not corrupt chunk 0 or pad the tail", async () => {
    const { storage } = makeFakeOpfs({ ignoreSubarrayBounds: true });
    const handle = await createExportTarget({ storage, now: () => 5_000_000 });
    const st = handle.target as unknown as {
      _start(): void;
      _write(data: Uint8Array, pos: number): void;
      _flush(): Promise<void>;
      _finalize(): Promise<void>;
    };
    const ftyp = new Uint8Array(28).fill(0x11);
    const placeholder = new Uint8Array(16).fill(0x22);
    const body = new Uint8Array(9 * 1024 * 1024).fill(0xaa); // >2 chunks so chunk 0 flushes before finalize
    const patchedMdat = new Uint8Array(16).fill(0x77);
    const moov = new Uint8Array(123).fill(0xbb);

    st._start();
    st._write(ftyp, 0);
    st._write(placeholder, 28);
    st._write(body, 44);
    await st._flush();
    // Simulate Mediabunny finalizing: patch mdat header at byte 28 and write moov at EOF
    st._write(patchedMdat, 28);
    st._write(moov, 44 + body.byteLength);
    await st._flush();
    await st._finalize();

    const out = new Uint8Array(await (await handle.result()).arrayBuffer());
    expect(out.byteLength).toBe(44 + body.byteLength + moov.byteLength);
    expect(out.subarray(0, 28)).toEqual(ftyp);
    expect(out.subarray(28, 44)).toEqual(patchedMdat);
    expect(out.subarray(44, 60)).toEqual(new Uint8Array(16).fill(0xaa));
    expect(out.subarray(out.byteLength - moov.byteLength)).toEqual(moov);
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
