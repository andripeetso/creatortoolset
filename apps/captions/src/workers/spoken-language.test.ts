import { describe, expect, it } from "vitest";
import { spokenLanguage } from "./spoken-language";

/** A stand-in for the speech pipeline: its model answers the start token with `next`. */
const pipe = (config: object | undefined, next = 0) => ({
  processor: async (pcm: Float32Array) => ({ input_features: pcm.length }),
  model: {
    generation_config: config,
    generate: async (o: { decoder_input_ids: number[][] }) => ({ data: [BigInt(o.decoder_input_ids[0][0]), BigInt(next)] }),
  },
});
const multilingual = { is_multilingual: true, decoder_start_token_id: 50258, lang_to_id: { "<|en|>": 50259, "<|de|>": 50261, "<|es|>": 50262 } };
const pcm = new Float32Array(16000);

describe("spokenLanguage", () => {
  it("is the language the model itself hears", async () => {
    expect(await spokenLanguage(pipe(multilingual, 50261), pcm)).toBe("de");
    expect(await spokenLanguage(pipe(multilingual, 50262), pcm)).toBe("es");
  });

  it("chooses only among the languages the person speaks; one of them is the answer without listening", async () => {
    const asked: { suppress_tokens?: number[] }[] = [];
    const t = pipe({ ...multilingual, suppress_tokens: [1, 2] }, 50261);
    const generate = t.model.generate;
    t.model.generate = async (o) => (asked.push(o as object), generate(o));
    expect(await spokenLanguage(t, pcm, ["en", "de"])).toBe("de");
    // Spanish, which they don't speak, is ruled out beside what the model rules out itself
    expect(asked[0]!.suppress_tokens).toEqual([1, 2, 50262]);
    expect(await spokenLanguage(t, pcm, ["es"])).toBe("es");
    expect(await spokenLanguage(t, pcm, ["xx"])).toBe("de"); // a language the model doesn't know rules nothing out
    expect(asked.map((o) => o.suppress_tokens)).toEqual([[1, 2, 50262], undefined]);
    expect(await spokenLanguage(pipe({ is_multilingual: false }), pcm, ["et"])).toBeNull();
  });

  it("is null for an English-only model, which refuses a language", async () => {
    expect(await spokenLanguage(pipe({ is_multilingual: false }), pcm)).toBeNull();
    expect(await spokenLanguage(pipe(undefined), pcm)).toBeNull();
  });

  it("is null when the model's first word isn't a language", async () => {
    expect(await spokenLanguage(pipe(multilingual, 123), pcm)).toBeNull();
  });

  it("samples multiple 30 s windows on longer clips, skipping silent intros and taking the majority vote", async () => {
    const rate = 16_000;
    const long = new Float32Array(120 * rate); // 2 minutes
    // First 30 s: silence; 30..120 s: active speech-level signal
    for (let i = 30 * rate; i < long.length; i++) long[i] = 0.2 * Math.sin(i / 20);
    const langs = { is_multilingual: true, decoder_start_token_id: 50258, lang_to_id: { "<|en|>": 50259, "<|et|>": 50265 } };
    const seen: number[] = [];
    const model = {
      processor: async (slice: Float32Array) => {
        const idx = seen.length;
        seen.push(slice.length);
        return { input_features: idx };
      },
      model: {
        generation_config: langs,
        // Both active windows (middle + late) detect Estonian
        generate: async () => ({ data: [50258n, 50265n] }),
      },
    };
    expect(await spokenLanguage(model, long)).toBe("et");
    // Silent opening window was skipped, leaving middle and late windows
    expect(seen).toHaveLength(2);

    // Active intro in English + middle and late in Estonian -> majority vote picks Estonian
    const activeAll = new Float32Array(120 * rate);
    for (let i = 0; i < activeAll.length; i++) activeAll[i] = 0.2 * Math.sin(i / 20);
    const answers = [50259n, 50265n, 50265n];
    let call = 0;
    const majorityModel = {
      processor: async (slice: Float32Array) => ({ input_features: slice.length }),
      model: {
        generation_config: langs,
        generate: async () => ({ data: [50258n, answers[call++]!] }),
      },
    };
    expect(await spokenLanguage(majorityModel, activeAll)).toBe("et");
    expect(call).toBe(3);
  });
});
