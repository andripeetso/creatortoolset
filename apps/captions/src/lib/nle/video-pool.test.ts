import { describe, expect, it } from "vitest";
import { MAX_VIDEOS, VIDEO_MEMORY_BUDGET, estimateDecoderBytes, pickVideoEvictions } from "./video-pool";

describe("estimateDecoderBytes", () => {
  it("scales with resolution so 4K decoders weigh far more than 720p decoders", () => {
    const b720 = estimateDecoderBytes(1280, 720);
    const b1080 = estimateDecoderBytes(1920, 1080);
    const b4k = estimateDecoderBytes(3840, 2160);
    expect(b720).toBeLessThan(b1080);
    expect(b1080).toBeLessThan(b4k);
    expect(b4k).toBeGreaterThan(b720 * 5);
    // Unknown dimensions fall back to 1080p estimate
    expect(estimateDecoderBytes(0, 0)).toBe(b1080);
    expect(estimateDecoderBytes(undefined, undefined)).toBe(b1080);
  });
});

describe("pickVideoEvictions", () => {
  const b4k = estimateDecoderBytes(3840, 2160);
  const b720 = estimateDecoderBytes(1280, 720);

  it("still enforces MAX_VIDEOS as an upper safety cap for small videos", () => {
    const open720 = Array.from({ length: MAX_VIDEOS }, (_, i) => ({
      key: `720-${i}`,
      bytes: b720,
      used: 100 + i,
      busy: i === MAX_VIDEOS - 1,
    }));
    const res = pickVideoEvictions(open720, { reserveCount: 1, reserveBytes: b720 });
    expect(res).toEqual({ evict: ["720-0"], hasRoom: true });
  });

  it("never evicts busy decoders and reports hasRoom=false when busy decoders fill the budget", () => {
    const busy4k = [
      { key: "a", bytes: b4k, used: 1, busy: true },
      { key: "b", bytes: b4k, used: 2, busy: true },
    ];
    const res = pickVideoEvictions(busy4k, { reserveCount: 1, reserveBytes: b4k });
    expect(res).toEqual({ evict: [], hasRoom: false });
  });

  it("prefers evicting heavier decoders first when LRU timestamps tie", () => {
    const mixed = [
      { key: "small", bytes: b720, used: 5, busy: false },
      { key: "large", bytes: b4k, used: 5, busy: false },
      { key: "active", bytes: b4k, used: 10, busy: true },
    ];
    const res = pickVideoEvictions(mixed, { maxBytes: b4k + b720 });
    expect(res).toEqual({ evict: ["large"], hasRoom: true });
  });

  it("allows opening a single oversized video when the pool is otherwise empty", () => {
    const huge = VIDEO_MEMORY_BUDGET * 2;
    expect(pickVideoEvictions([], { reserveCount: 1, reserveBytes: huge })).toEqual({ evict: [], hasRoom: true });
  });
});
