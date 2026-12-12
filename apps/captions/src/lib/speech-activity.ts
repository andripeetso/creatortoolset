/**
 * Avoid asking the recognizer to invent text for a steady soundtrack on first import.
 * This is a level-change heuristic for 16 kHz mono, not a speech classifier. A manual
 * request always gets to try the recognizer, even for heavily compressed speech.
 */
export function hasSpeechActivity(pcm: Float32Array): boolean {
  const frame = 640; // 40 ms
  if (pcm.length < frame * 18) return pcm.some((sample) => Math.abs(sample) >= 0.0001);

  let previous = 0;
  let older = -Infinity;
  let recent = -Infinity;
  for (let i = 0; i + frame <= pcm.length; i += frame) {
    let power = 0;
    for (let j = i; j < i + frame; j++) power += pcm[j] * pcm[j];
    power = Math.max(power / frame, 1e-8);
    // Three changes of at least 5 dB within 720 ms. A single fade or splice
    // between repeated music beds needn't trigger a transcript.
    if (i && Math.max(previous, power) > 3.16 * Math.min(previous, power)) {
      if (i - older < frame * 18) return true;
      older = recent;
      recent = i;
    }
    previous = power;
  }
  return false;
}
