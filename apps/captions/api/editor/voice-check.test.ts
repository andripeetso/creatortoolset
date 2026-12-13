import { expect, it } from "vitest";
import { joinTimings, voiceTiming } from "./voice-check";

it("combines both quiet handles and only the padding actually added at the cut", () => {
  const take = voiceTiming({ perSecond: 10, peaks: [0, 0.3, ...Array(10).fill(0.003), 0.5, 0, 0] }, null, [], 1.5, 0.85);
  expect(take).toEqual({
    basis: "waveform", resolution_s: 0.1, leading_s: 0.1, trailing_s: 0.2,
    pauses: [{ start_s: 0.2, end_s: 1.2, duration_s: 1 }],
  });
  expect(joinTimings([take, take, take], [0.9, 0.2], 0.85)).toEqual([
    { after_part: 1, padding_s: 0.9, total_s: 1.2, review: true },
    { after_part: 2, padding_s: 0.2, total_s: 0.5, review: false },
  ]);
});

it("never counts unknown tails or silent files as clean joins", () => {
  expect(voiceTiming({ perSecond: 10, peaks: [0, 0, 0] }, null, [], 0.3, 0.85)).toBeNull();
  const take = voiceTiming(null, null, [{ start: 0.2, end: 1, text: "Hello" }], undefined, 0.85);
  expect(take).toMatchObject({ basis: "segments", trailing_s: null });
  expect(joinTimings([take, take], [], 0.85)[0]).toMatchObject({ total_s: null, review: true });
});
