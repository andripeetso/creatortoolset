const SAMPLE_RATE = 16_000;
const WINDOW_SAMPLES = 30 * SAMPLE_RATE;
const SILENT_RMS = 0.002;
const ACTIVE_RMS = 0.005;

function rmsEnergy(slice: Float32Array): number {
  if (!slice.length) return 0;
  const stride = slice.length > 4096 ? 16 : 1;
  let sum = 0;
  let count = 0;
  for (let i = 0; i < slice.length; i += stride) {
    const v = slice[i]!;
    sum += v * v;
    count++;
  }
  return count ? Math.sqrt(sum / count) : 0;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function detectWindow(t: any, config: any, ids: Record<string, number>, slice: Float32Array, among: string[]): Promise<string | null> {
  const { input_features } = await t.processor(slice);
  const out = await t.model.generate({
    inputs: input_features,
    decoder_input_ids: [[config.decoder_start_token_id]],
    max_new_tokens: 1,
    // only the languages this person speaks are in the running: every other language's token is ruled out
    ...(among.length
      ? { suppress_tokens: [...(config.suppress_tokens ?? []), ...Object.keys(ids).filter((k) => !among.includes(k.slice(2, -2))).map((k) => ids[k]!)] }
      : {}),
  });
  const token = Number(out.data[out.data.length - 1]);
  const tag = Object.keys(ids).find((k) => ids[k] === token); // "<|de|>"
  return tag ? tag.slice(2, -2) : null;
}

/**
 * The language a multilingual model hears: on short clips (<= 30 s) it samples the clip directly; on longer recordings
 * it samples start, middle, and late 30 s windows (skipping silent intro/outro windows when active speech windows exist)
 * and picks the majority vote. Left alone the library assumes English, so another language comes out as English-sounding
 * nonsense. Null for an English-only model. `spoken`: the languages the person speaks (the workspace's videos', else
 * their own): one is the answer without listening, several are the only ones it chooses among, so a short clip in
 * Estonian is never heard as Greek.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function spokenLanguage(t: any, pcm: Float32Array, spoken: string[] = []): Promise<string | null> {
  const config = t.model.generation_config;
  const ids: Record<string, number> | undefined = config?.lang_to_id;
  if (!config?.is_multilingual || !ids) return null;
  const among = spoken.filter((c) => `<|${c}|>` in ids);
  if (among.length === 1) return among[0]!;
  if (pcm.length <= WINDOW_SAMPLES) return detectWindow(t, config, ids, pcm.subarray(0, WINDOW_SAMPLES), among);

  const offsets =
    pcm.length <= WINDOW_SAMPLES * 2
      ? [0, pcm.length - WINDOW_SAMPLES]
      : [0, Math.floor((pcm.length - WINDOW_SAMPLES) / 2), pcm.length - WINDOW_SAMPLES];
  const uniqueOffsets = [...new Set(offsets)];
  const candidates = uniqueOffsets.map((start) => {
    const slice = pcm.subarray(start, Math.min(pcm.length, start + WINDOW_SAMPLES));
    return { start, slice, energy: rmsEnergy(slice) };
  });
  // If any window has clear speech-level energy, ignore near-silent windows (e.g. silent intro/outro)
  const hasActive = candidates.some((c) => c.energy >= ACTIVE_RMS);
  const selected = hasActive ? candidates.filter((c) => c.energy >= SILENT_RMS) : candidates;

  const votes = new Map<string, { count: number; energy: number; first: number }>();
  for (let i = 0; i < selected.length; i++) {
    const c = selected[i]!;
    const lang = await detectWindow(t, config, ids, c.slice, among);
    if (!lang) continue;
    const prev = votes.get(lang);
    if (prev) {
      prev.count += 1;
      prev.energy += c.energy;
    } else {
      votes.set(lang, { count: 1, energy: c.energy, first: i });
    }
  }
  if (!votes.size) return null;
  const ranked = [...votes.entries()].sort(([, a], [, b]) => b.count - a.count || b.energy - a.energy || a.first - b.first);
  return ranked[0]![0];
}
