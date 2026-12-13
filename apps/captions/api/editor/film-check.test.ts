import { expect, it } from "vitest";
import { comparePictures } from "../../public/helper/film-check.mjs";

// Two passes over the same moving patterns. A contrast shift keeps their
// search keys identical but puts the average distance above the replay limit.
function passes(frames: number, exactTail = 0) {
  const stride = 24 * 16;
  const bytes = new Uint8Array(frames * stride * 2);
  let seed = 13;
  for (let i = 0; i < frames; i++) {
    const cells: number[] = Array.from({ length: 48 }, (_, k) => k < 24 ? -1 : 1);
    for (let j = 47; j > 0; j--) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const r = Math.floor(seed / 2 ** 32 * (j + 1));
      [cells[j], cells[r]] = [cells[r]!, cells[j]!];
    }
    for (let y = 0; y < 16; y++) for (let x = 0; x < 24; x++) {
      const sign = cells[Math.floor((y + 0.5) * 6 / 16) * 8 + Math.floor(x / 3)]!;
      const offset = i * stride + y * 24 + x;
      bytes[offset] = 128 + sign * 64;
      bytes[offset + frames * stride] = 128 + sign * (i < frames - exactTail ? 70 : 64);
    }
  }
  return bytes;
}

it("skips rejected overlaps in a long sequence but still finds a replay at the end", () => {
  expect(comparePictures(passes(4200)).matches).toEqual([]);
  const replay = comparePictures(passes(60, 6)).matches;
  expect(replay).toEqual([{ from_s: 6, at_s: 16, duration_s: 4 }]);
});
