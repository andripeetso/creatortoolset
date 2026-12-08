/** Upper safety cap on concurrently open `<video>` decoders regardless of resolution. */
export const MAX_VIDEOS = 6;
/** Memory budget for open `<video>` hardware decoders (384 MiB: ~2× 4K or up to MAX_VIDEOS 1080p/720p). */
export const VIDEO_MEMORY_BUDGET = 384 * 1024 * 1024;

const DEFAULT_WIDTH = 1920;
const DEFAULT_HEIGHT = 1080;
/** Decoded Picture Buffer + presentation surfaces (~10 frames × ~2 B/px for NV12/10-bit surfaces). */
const DPB_BYTES_PER_PIXEL = 20;
/** Baseline demuxer + codec working buffers per open `<video>` element (8 MiB). */
const CODEC_OVERHEAD_BYTES = 8 * 1024 * 1024;

/**
 * Estimates RAM/VRAM held by one open `<video>` decoder from its coded/display dimensions and codec buffer overhead.
 * Falls back to 1080p when dimensions are not yet known.
 */
export function estimateDecoderBytes(width?: number, height?: number): number {
  const w = typeof width === "number" && Number.isFinite(width) && width > 0 ? width : DEFAULT_WIDTH;
  const h = typeof height === "number" && Number.isFinite(height) && height > 0 ? height : DEFAULT_HEIGHT;
  return Math.round(w * h * DPB_BYTES_PER_PIXEL + CODEC_OVERHEAD_BYTES);
}

export type VideoPoolEntry = {
  key: string;
  bytes: number;
  used: number;
  busy: boolean;
};

/**
 * Memory-estimated LRU eviction for open `<video>` elements with `maxVideos` as an upper safety cap.
 * Evicts oldest-unused idle entries (heavier first on ties) until both count and estimated memory fit
 * (including an optional incoming reservation of `reserveCount` / `reserveBytes`).
 * Returns the keys to drop and whether the pool has room after eviction.
 */
export function pickVideoEvictions(
  entries: readonly VideoPoolEntry[],
  opts: {
    maxVideos?: number;
    maxBytes?: number;
    reserveCount?: number;
    reserveBytes?: number;
  } = {},
): { evict: string[]; hasRoom: boolean } {
  const maxVideos = opts.maxVideos ?? MAX_VIDEOS;
  const maxBytes = opts.maxBytes ?? VIDEO_MEMORY_BUDGET;
  const reserveCount = opts.reserveCount ?? 0;
  const reserveBytes = opts.reserveBytes ?? 0;

  let count = entries.length;
  let bytes = entries.reduce((sum, e) => sum + e.bytes, 0);
  const withinLimits = () => count + reserveCount <= maxVideos && (count === 0 || bytes + reserveBytes <= maxBytes);

  const evict: string[] = [];
  if (!withinLimits()) {
    const idle = entries
      .filter((e) => !e.busy)
      .sort((a, b) => (a.used !== b.used ? a.used - b.used : b.bytes - a.bytes));
    for (const e of idle) {
      if (withinLimits()) break;
      evict.push(e.key);
      count -= 1;
      bytes -= e.bytes;
    }
  }
  return { evict, hasRoom: withinLimits() };
}
