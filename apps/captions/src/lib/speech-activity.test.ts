import { expect, it } from "vitest";
import { hasSpeechActivity } from "./speech-activity";

it("leaves silence and steady sound with a splice alone", () => {
  const track = new Float32Array(32000);
  expect(hasSpeechActivity(track)).toBe(false);
  track.fill(0.02);
  track.fill(0, 16000, 16640);
  expect(hasSpeechActivity(track)).toBe(false);
});

it("keeps brief, low-level syllables even after a long lead-in", () => {
  const track = new Float32Array(64000);
  track.fill(0.002, 48000, 50560);
  track.fill(0.004, 52480, 55040);
  expect(hasSpeechActivity(track)).toBe(true);
  expect(hasSpeechActivity(track.subarray(48000, 50560))).toBe(true);
});
