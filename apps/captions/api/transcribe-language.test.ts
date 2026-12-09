import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

process.env.DATA_DIR = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "transcribe-language-"));
delete process.env.APP_SECRET;
process.env.DEEPGRAM_API_KEY = "dg-test";
const { LOCAL_USER } = await import("./users");
const { transcribeWav, wavWrap } = await import("./transcribe");

/** Deepgram as it answered his clips: English hears `en` words, detection hears `other` in `language`. */
function deepgram(en: number, other: number, language: string) {
  const urls: string[] = [];
  const words = (n: number, w: string) => Array.from({ length: n }, (_, i) => ({ word: w, punctuated_word: w, start: i * 0.3, end: i * 0.3 + 0.2 }));
  vi.stubGlobal("fetch", async (url: string) => {
    urls.push(String(url));
    const detect = String(url).includes("detect_language=true");
    return Response.json({
      results: { channels: [{ alternatives: [{ words: detect ? words(other, "tere") : words(en, "hi") }], ...(detect ? { detected_language: language } : {}) }] },
    });
  });
  return urls;
}

const seconds = (s: number) => wavWrap(new Uint8Array(s * 32000), 16000);

afterEach(() => vi.unstubAllGlobals());
afterAll(() => vi.unstubAllGlobals());

describe("Deepgram hears languages other than English", () => {
  it("English speech is asked once, in English", async () => {
    const urls = deepgram(40, 0, "es");
    const r = await transcribeWav(seconds(20), LOCAL_USER, { fillers: true });
    expect(urls).toHaveLength(1);
    expect(urls[0]).toMatch(/language=en/);
    expect(r).toMatchObject({ language: "en" });
  });

  it("Estonian, which English hears no words of, comes from the detected language", async () => {
    const urls = deepgram(0, 37, "et");
    const r = await transcribeWav(seconds(13), LOCAL_USER, { fillers: true });
    expect(urls[1]).toMatch(/detect_language=true/);
    expect(urls[1]).toMatch(/filler_words=true/);
    expect(urls[1]).not.toMatch(/language=en/);
    expect(r).toMatchObject({ language: "et" });
    expect("words" in r && r.words).toHaveLength(37);
  });

  it("a quiet English clip stays English when detection hears less", async () => {
    deepgram(2, 0, "es");
    const r = await transcribeWav(seconds(30), LOCAL_USER);
    expect(r).toMatchObject({ language: "en" });
    expect("words" in r && r.words.map((w) => w.text)).toEqual(["hi", "hi"]);
  });

  it("uses language=multi for mixed languages (e.g. ['et', 'en']) and gates keyterm strictly to English", async () => {
    const { writeVoicePrefs } = await import("./lib/speech");
    const { supportsKeyterm } = await import("./transcribe");
    expect(supportsKeyterm("en")).toBe(true);
    expect(supportsKeyterm("en-US")).toBe(true);
    expect(supportsKeyterm("multi")).toBe(false);
    expect(supportsKeyterm("et")).toBe(false);
    expect(supportsKeyterm("detect")).toBe(false);

    writeVoicePrefs(LOCAL_USER.username, { words: [{ term: "Tiny Acrobatics", soundsLike: [] }] });
    try {
      const urlsMulti: string[] = [];
      vi.stubGlobal("fetch", async (url: string) => {
        urlsMulti.push(String(url));
        return Response.json({
          results: { channels: [{ alternatives: [{ words: [{ word: "tere", punctuated_word: "Tere", start: 0, end: 0.3 }] }], detected_language: "et" }] },
        });
      });
      await transcribeWav(seconds(5), LOCAL_USER, { languages: ["et", "en"] });
      expect(urlsMulti[0]).toMatch(/language=multi/);
      expect(urlsMulti[0]).not.toMatch(/keyterm=/);
      // the chosen languages have a say in the multilingual ask: each one it knows is a hint, one it does not is left out
      expect(urlsMulti[0]).toMatch(/language=multi&language_hint=et&language_hint=en/);
      urlsMulti.length = 0;
      await transcribeWav(seconds(5), LOCAL_USER, { languages: ["et", "is"] });
      expect(urlsMulti[0]).toMatch(/language_hint=et/);
      expect(urlsMulti[0]).not.toMatch(/language_hint=is/);
      // hints the service refuses are dropped and the same sound asked again, so the transcript still comes
      const urlsRefused: string[] = [];
      vi.stubGlobal("fetch", async (url: string) => {
        urlsRefused.push(String(url));
        return String(url).includes("language_hint")
          ? new Response(JSON.stringify({ err_code: "INVALID_QUERY_PARAMETER" }), { status: 400 })
          : Response.json({ results: { channels: [{ alternatives: [{ words: [{ word: "tere", punctuated_word: "Tere", start: 0, end: 0.3 }] }], detected_language: "et" }] } });
      });
      expect(await transcribeWav(seconds(5), LOCAL_USER, { languages: ["et", "en"] })).toMatchObject({ words: [{ text: "Tere" }] });
      expect(urlsRefused.filter((u) => !u.includes("language_hint")).length).toBeGreaterThan(0);
      // any other refusal is not the hints' doing: it is the answer, not asked a second round without them
      const urlsOther: string[] = [];
      vi.stubGlobal("fetch", async (url: string) => {
        urlsOther.push(String(url));
        return new Response("no", { status: 422 });
      });
      await transcribeWav(seconds(5), LOCAL_USER, { languages: ["et", "en"] });
      expect(urlsOther.filter((u) => u.includes("deepgram")).map((u) => u.includes("language_hint"))).toEqual([true]);

      const urlsEn: string[] = [];
      vi.stubGlobal("fetch", async (url: string) => {
        urlsEn.push(String(url));
        return Response.json({
          results: { channels: [{ alternatives: [{ words: [{ word: "hi", punctuated_word: "hi", start: 0, end: 0.2 }] }] }] },
        });
      });
      await transcribeWav(seconds(1), LOCAL_USER, { languages: ["en"] });
      expect(urlsEn[0]).toMatch(/language=en/);
      expect(urlsEn[0]).toMatch(/keyterm=Tiny\+Acrobatics|keyterm=Tiny%20Acrobatics/);
    } finally {
      writeVoicePrefs(LOCAL_USER.username, { words: [] });
    }
  });

  it("enables diarize=true when requested or on multi-channel WAV and preserves speaker IDs", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      urls.push(String(url));
      return Response.json({
        results: {
          channels: [{ alternatives: [{ words: [{ word: "hello", punctuated_word: "Hello", start: 0, end: 0.3, speaker: 1 }] }] }],
        },
      });
    });
    const stereo = wavWrap(new Uint8Array(2 * 48000 * 2 * 2), 48000, 2, 16);
    const r = await transcribeWav(stereo, LOCAL_USER, { languages: ["en"] });
    expect(urls[0]).toMatch(/diarize=true/);
    expect("words" in r && r.words[0]?.speaker).toBe(1);
  });

  it("retries transient 429/503 responses and bounds chunk concurrency", async () => {
    const { DEEPGRAM_CONCURRENCY, mapWithConcurrency } = await import("./transcribe");
    let attempts = 0;
    vi.stubGlobal("fetch", async () => {
      attempts++;
      if (attempts < 3) return new Response("rate limited", { status: 429 });
      return Response.json({
        results: { channels: [{ alternatives: [{ words: [{ word: "ok", punctuated_word: "ok", start: 0, end: 0.2 }] }] }] },
      });
    });
    const r = await transcribeWav(seconds(1), LOCAL_USER, { languages: ["en"], retryBaseMs: 1 });
    expect(attempts).toBe(3);
    expect("words" in r && r.words.map((w) => w.text)).toEqual(["ok"]);

    let active = 0;
    let peak = 0;
    const out = await mapWithConcurrency(
      Array.from({ length: 18 }, (_, i) => i),
      DEEPGRAM_CONCURRENCY,
      async (n) => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((res) => setTimeout(res, 10));
        active--;
        return n * 2;
      },
    );
    expect(peak).toBeLessThanOrEqual(DEEPGRAM_CONCURRENCY);
    expect(out).toHaveLength(18);
    expect(out[17]).toBe(34);
  });

  it("parses real WAV numChannels/bitsPerSample and detects compressed audio MIME types", async () => {
    const { detectAudioContentType, parseWav } = await import("./transcribe");
    const stereo24 = wavWrap(new Uint8Array(48000 * 2 * 3), 48000, 2, 24);
    const parsed = parseWav(stereo24);
    expect(parsed).not.toBeNull();
    expect(parsed!.numChannels).toBe(2);
    expect(parsed!.bitsPerSample).toBe(24);
    expect(parsed!.sampleRate).toBe(48000);
    expect(parsed!.blockAlign).toBe(6);
    expect(parsed!.bytesPerSec).toBe(48000 * 6);

    expect(detectAudioContentType(new Uint8Array([0x49, 0x44, 0x33, 0x03]), "")).toBe("audio/mpeg"); // ID3 MP3
    expect(detectAudioContentType(new Uint8Array([0x4f, 0x67, 0x67, 0x53]), "")).toBe("audio/ogg"); // Ogg
    expect(detectAudioContentType(new Uint8Array([0x66, 0x4c, 0x61, 0x43]), "")).toBe("audio/flac"); // FLAC
    expect(detectAudioContentType(new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]), "")).toBe("audio/mp4"); // M4A/MP4 ftyp
  });
});
