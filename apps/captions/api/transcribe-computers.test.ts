import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { TRANSCRIBE_KIND } from "../contracts/devices";

const dir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "transcribe-computers-"));
process.env.DATA_DIR = dir;
delete process.env.APP_SECRET; // one person's own install: every request is the local admin
delete process.env.CT_LOCAL;
vi.mock("./plugins.gen", () => ({ serverPlugins: [] }));

const app = (await import("./boot")).default;
const { LOCAL_USER } = await import("./users");
const { pairDevice, touchDevice } = await import("./lib/devices");
const { writeVoicePrefs } = await import("./lib/speech");
const { CAPTION_LIMITS, ComputerBusy, MIC_LIMITS, transcribeOnComputer } = await import("./lib/computer-transcribe");
const { ffmpegCommand } = await import("./ffmpeg-runtime");
const { STYLE_PRESETS } = await import("../src/lib/types");

const me = LOCAL_USER.username;
const json = (body: unknown, token?: string) => ({
  method: "POST",
  headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
  body: JSON.stringify(body),
});
const pc = pairDevice(me, "Tiny PC");
await app.request("/api/devices/relay/report", json({ drivers: [], homes: [], machine: { os: "linux", cpus: 32, gpuMemGb: 16 } }, pc.token));
const claim = async () =>
  (await (await app.request("/api/devices/relay/editor/claim", json({ kinds: [TRANSCRIBE_KIND], models: ["whisper-large-v3-turbo"] }, pc.token))).json()) as {
    job: { id: number } | null;
  };
/** The computer's claim, as often as it takes for the page's request to reach the queue. */
async function claimJob(): Promise<{ id: number }> {
  for (let i = 0; i < 100; i++) {
    const { job } = await claim();
    if (job) return job;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("no transcript was queued");
}

/** A second of silence as the page sends it: a 16 kHz mono 16-bit WAV. */
const wav = (() => {
  const pcm = 32_000;
  const b = Buffer.alloc(44 + pcm);
  b.write("RIFF", 0);
  b.writeUInt32LE(36 + pcm, 4);
  b.write("WAVEfmt ", 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(16000, 24);
  b.writeUInt32LE(32000, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write("data", 36);
  b.writeUInt32LE(pcm, 40);
  return b;
})();
const transcribe = (engine = "") => app.request(`/api/transcribe${engine && `?engine=${engine}`}`, { method: "POST", headers: { "content-type": "audio/wav" }, body: wav });

/** Deepgram as it answers; how often it was asked. */
function deepgram() {
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    asked.push(String(url));
    const words = [{ word: "hello", punctuated_word: "Hello.", start: 0.1, end: 0.5 }];
    return Response.json({ results: { channels: [{ alternatives: [{ words }] }] } });
  });
  return asked;
}

// the computer's own words, seconds as the helper and the Mac send them
const fromComputer = [
  { text: "Tere", start: 0.12, end: 0.48 },
  { text: "tulemast", start: 0.52, end: 1.1 },
];

writeVoicePrefs(me, { stt: { per: { captions: { engine: "local", model: "whisper-large-v3-turbo" } } } });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("captions on the person's own computers", () => {
  it("a computer that is on writes them, with times in seconds the layout lays out", async () => {
    vi.stubEnv("DEEPGRAM_API_KEY", "dg-test");
    const asked = deepgram();
    await claim(); // says it has turbo, and is on
    expect(await (await app.request("/api/transcribe/available")).json()).toMatchObject({ available: true, computers: "Whisper large-v3 turbo" });
    const answer = transcribe();
    const job = await claimJob();
    expect((await app.request(`/api/devices/relay/transcribe/${job.id}`, json({ words: fromComputer, language: "et" }, pc.token))).status).toBe(200);
    const res = await answer;
    expect(res.status).toBe(200);
    const got = (await res.json()) as { words: typeof fromComputer; language: string; note?: string };
    expect(got).toEqual({ words: fromComputer, language: "et" });
    expect(asked).toEqual([]); // nothing went to Deepgram
    // laid on screen by their times, as Deepgram's are
    const laid = await app.request("/api/captions/layout", json({ words: got.words, style: STYLE_PRESETS[0].style, width: 1080, height: 1920 }));
    const { cues } = (await laid.json()) as { cues: { start: number; end: number; words: { text: string; start: number; end: number }[] }[] };
    expect(cues[0]!.start).toBe(0.12);
    expect(cues.flatMap((c) => c.words.map(({ text, start, end }) => ({ text, start, end })))).toEqual(fromComputer);
  });

  it("the computer fails: Deepgram writes them, and says why quietly", async () => {
    vi.stubEnv("DEEPGRAM_API_KEY", "dg-test");
    const asked = deepgram();
    const answer = transcribe();
    const job = await claimJob();
    await app.request(`/api/devices/relay/transcribe/${job.id}/fail`, json({ error: "Out of memory" }, pc.token));
    const got = (await (await answer).json()) as { words: { text: string }[]; note: string };
    expect(got.words.map((w) => w.text)).toEqual(["Hello."]);
    expect(got.note).toBe("Your computers could not do it: written by Deepgram");
    expect(asked).toHaveLength(1);
  });

  it("no computer on: Deepgram at once; with no key either, the page's own model (USE_BROWSER)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 10 * 60_000); // the PC has not been heard from in ten minutes
      vi.stubEnv("DEEPGRAM_API_KEY", "dg-test");
      deepgram();
      const got = (await (await transcribe()).json()) as { note: string };
      expect(got.note).toBe("Your computers are off: written by Deepgram");
      vi.stubEnv("DEEPGRAM_API_KEY", "");
      const res = await transcribe();
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ code: "USE_BROWSER", why: "Your computers are off" });
      // the page still offers the engine: its request falls back by itself
      expect(await (await app.request("/api/transcribe/available")).json()).toMatchObject({ available: true, computers: "Whisper large-v3 turbo" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("a computer that is on but busy never holds a caption longer than a minute, and captions go before library transcripts", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    try {
      await claim();
      const audio = path.join(dir, "c.wav");
      writeFileSync(audio, wav);
      const library = transcribeOnComputer(me, "whisper-large-v3-turbo", [], audio);
      const p = transcribeOnComputer(me, "whisper-large-v3-turbo", [], audio, CAPTION_LIMITS);
      // the caption, asked second, is the one a computer is handed first
      const first = (await claim()).job!;
      await app.request(`/api/devices/relay/transcribe/${first.id}`, json({ words: [{ text: "caption", start: 0, end: 1 }], language: "en" }, pc.token));
      await expect(p).resolves.toMatchObject({ words: [{ text: "caption" }] });
      void library.catch(() => {});
      // the library's transcript is with the computer now; the next caption waits, and goes another way in under a minute
      expect((await claim()).job).not.toBeNull();
      const q = transcribeOnComputer(me, "whisper-large-v3-turbo", [], audio, CAPTION_LIMITS);
      const busy = expect(q).rejects.toBeInstanceOf(ComputerBusy);
      for (let t = 0; t <= CAPTION_LIMITS.claimMs; t += 15_000) {
        await vi.advanceTimersByTimeAsync(15_000);
        touchDevice(pc.device.id); // on, and claiming nothing (busy with the library's)
      }
      await busy;
    } finally {
      vi.useRealTimers();
    }
  });

  it("captions chosen on Deepgram never go to a computer (as before)", async () => {
    writeVoicePrefs(me, { stt: { per: { captions: { engine: "deepgram" } } } });
    vi.stubEnv("DEEPGRAM_API_KEY", "dg-test");
    const asked = deepgram();
    await claim();
    const got = (await (await transcribe()).json()) as { words: { text: string }[]; note?: string };
    expect(got.words.map((w) => w.text)).toEqual(["Hello."]);
    expect(got.note).toBeUndefined();
    expect(asked).toHaveLength(1);
    // the model on their computer is still there to pick for a run
    expect(await (await app.request("/api/transcribe/available")).json()).toEqual({ available: true, allowed: true, engine: "deepgram/nova-3", engines: ["local/whisper-large-v3-turbo"] });
    const answer = transcribe("local/whisper-large-v3-turbo");
    const job = await claimJob();
    await app.request(`/api/devices/relay/transcribe/${job.id}`, json({ words: fromComputer, language: "et" }, pc.token));
    expect(await (await answer).json()).toEqual({ words: fromComputer, language: "et" });
    expect(asked).toHaveLength(1); // Deepgram was not asked again
    writeVoicePrefs(me, { stt: { per: { captions: { engine: "local", model: "whisper-large-v3-turbo" } } } });
  });

  it("a run picks another engine: a key's service writes it, and the computers are not asked", async () => {
    vi.stubEnv("DEEPGRAM_API_KEY", "dg-test");
    vi.stubEnv("OPENAI_API_KEY", "oa-test");
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      asked.push(String(url));
      if (String(url).includes("deepgram")) return Response.json({ results: { channels: [{ alternatives: [{ words: [{ word: "hello", punctuated_word: "Hello.", start: 0.1, end: 0.5 }] }] }] } });
      return Response.json({ language: "en", duration: 1, segments: [{ start: 0, end: 1, text: " From OpenAI" }], words: [{ word: "From", start: 0.1, end: 0.3 }, { word: "OpenAI", start: 0.3, end: 0.8 }] });
    });
    await claim();
    expect(await (await app.request("/api/transcribe/available")).json()).toMatchObject({ computers: "Whisper large-v3 turbo", engines: ["deepgram/nova-3", "openai/whisper-1"] });
    // the languages the person speaks go to the page, for its own models to choose among
    writeVoicePrefs(me, { languages: ["et", "en"] });
    expect(await (await app.request("/api/transcribe/available")).json()).toMatchObject({ languages: ["et", "en"] });
    writeVoicePrefs(me, { languages: [] });
    const dg = (await (await transcribe("deepgram/nova-3")).json()) as { words: { text: string }[]; note?: string };
    expect(dg.words.map((w) => w.text)).toEqual(["Hello."]);
    expect(dg.note).toBeUndefined();
    const oa = (await (await transcribe("openai/whisper-1")).json()) as { words: unknown[] };
    expect(oa.words).toEqual([{ text: "From", start: 0.1, end: 0.3 }, { text: "OpenAI", start: 0.3, end: 0.8 }]);
    expect(asked.map((u) => new URL(u).host)).toEqual(["api.deepgram.com", "api.openai.com"]);
    expect((await claim()).job).toBeNull(); // nothing was queued for the computer
    // a key that is not there, a model no computer holds, and a name that is no engine are said
    vi.stubEnv("OPENAI_API_KEY", "");
    expect(await (await transcribe("openai/whisper-1")).json()).toMatchObject({ code: "SPEECH", reason: "missing-key", engine: "openai" });
    expect(await (await transcribe("local/parakeet-tdt-0.6b-v3")).json()).toMatchObject({ code: "SPEECH", reason: "model-unavailable" });
    expect((await transcribe("local/nothing")).status).toBe(400);
  });
});

/** What the phone sends: a second of AAC in m4a, 16 kHz mono. */
const m4a = path.join(dir, "phone.m4a");
execFileSync(ffmpegCommand(), ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=duration=1", "-ac", "1", "-ar", "16000", "-c:a", "aac", m4a]);
const say = () => app.request("/api/transcribe/mic", { method: "POST", headers: { "content-type": "audio/mp4" }, body: readFileSync(m4a) });

/** Deepgram and OpenAI as they answer; the addresses asked. */
function keyEngines() {
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    asked.push(String(url));
    if (String(url).includes("deepgram")) return Response.json({ results: { channels: [{ alternatives: [{ words: [{ word: "hello", punctuated_word: "Hello.", start: 0.1, end: 0.5 }] }] }] } });
    return Response.json({ language: "en", segments: [{ start: 0, end: 1, text: " From OpenAI." }], words: [] });
  });
  return asked;
}
const keys = (deepgram: string, openai: string) => {
  vi.stubEnv("DEEPGRAM_API_KEY", deepgram);
  vi.stubEnv("OPENAI_API_KEY", openai);
};

describe("talking to the assistant on the person's own computers", () => {
  const onComputers = () => writeVoicePrefs(me, { stt: { per: { mic: { engine: "local", model: "whisper-large-v3-turbo" } } } });

  it("a computer that is on writes it down, and nothing goes to a service", async () => {
    onComputers();
    keys("dg-test", "sk-test");
    const asked = keyEngines();
    await claim();
    const answer = say();
    const job = await claimJob();
    await app.request(`/api/devices/relay/transcribe/${job.id}`, json({ words: fromComputer, language: "et" }, pc.token));
    const res = await answer;
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ text: "Tere tulemast", language: "et", engine: "computer" });
    expect(asked).toEqual([]);
  });

  it("the computer fails: the person's Deepgram key writes it, with a note", async () => {
    onComputers();
    keys("dg-test", "");
    const asked = keyEngines();
    const answer = say();
    const job = await claimJob();
    await app.request(`/api/devices/relay/transcribe/${job.id}/fail`, json({ error: "Out of memory" }, pc.token));
    expect(await (await answer).json()).toEqual({ text: "Hello.", language: "en", engine: "deepgram", note: "Your computers could not do it: written by Deepgram" });
    expect(asked).toHaveLength(1);
  });

  it("on but busy: no computer takes it in a few seconds, and OpenAI writes it", async () => {
    onComputers();
    keys("", "sk-test");
    const asked = keyEngines();
    await claim(); // on; and nothing claims the recording
    const t0 = Date.now();
    const got = (await (await say()).json()) as { text: string; note: string };
    expect(Date.now() - t0).toBeLessThan(MIC_LIMITS.claimMs + 3_000);
    expect(got).toMatchObject({ text: "From OpenAI.", note: "Your computers are busy: written by OpenAI" });
    expect(asked).toEqual([expect.stringMatching(/\/audio\/transcriptions$/)]);
  }, 20_000);

  it("computers off: the key at once; with no key, the computer-off reason (the phone's mic)", async () => {
    onComputers();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 10 * 60_000); // the PC has not been heard from in ten minutes
      keys("dg-test", "");
      keyEngines();
      expect(((await (await say()).json()) as { note: string }).note).toBe("Your computers are off: written by Deepgram");
      keys("", "");
      const asked = keyEngines();
      const res = await say();
      expect(res.status).toBe(422);
      expect(await res.json()).toEqual({
        error: "Needs one of your computers with a speech model, turned on. Turn one on, or add a Deepgram or OpenAI key in Settings → API keys.",
        code: "SPEECH",
        reason: "computer-off",
        engine: "local",
      });
      expect(asked).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a caller picks the key's service and the languages for one recording (the Mac app's dictation)", async () => {
    keys("dg-test", "oa-test");
    const asked = keyEngines();
    await claim(); // their computer is on, and would be asked first
    const pick = (q: string) => app.request(`/api/transcribe/mic?${q}`, { method: "POST", headers: { "content-type": "audio/mp4" }, body: readFileSync(m4a) });
    expect(await (await pick("engine=openai/whisper-1&languages=et")).json()).toMatchObject({ text: "From OpenAI.", engine: "openai" });
    expect(await (await pick("engine=deepgram/nova-3&languages=en,et")).json()).toMatchObject({ text: "Hello.", engine: "deepgram" });
    expect(asked.map((u) => new URL(u).host)).toEqual(["api.openai.com", "api.deepgram.com"]);
    // Deepgram was told the languages spoken
    expect(asked[1]).toMatch(/language=multi|language=en|language=et|detect_language/);
    expect((await claim()).job).toBeNull(); // nothing went to the computer
    expect((await pick("engine=deepgram/nothing")).status).toBe(400);
    vi.stubEnv("OPENAI_API_KEY", "");
    expect(await (await pick("engine=openai/whisper-1")).json()).toMatchObject({ code: "SPEECH", reason: "missing-key" });
  });

  it("a mic set to Deepgram never goes to a computer", async () => {
    writeVoicePrefs(me, { stt: { per: { mic: { engine: "deepgram" } } } });
    keys("dg-test", "");
    const asked = keyEngines();
    await claim();
    expect(await (await say()).json()).toEqual({ text: "Hello.", language: "en", engine: "deepgram" });
    expect((await claim()).job).toBeNull();
    expect(asked).toHaveLength(1);
  });

  it("a computer is handed the mic first, then captions, then library transcripts", async () => {
    await claim();
    const audio = path.join(dir, "q.wav");
    writeFileSync(audio, wav);
    const asked = [
      transcribeOnComputer(me, "whisper-large-v3-turbo", [], audio, {}),
      transcribeOnComputer(me, "whisper-large-v3-turbo", [], audio, CAPTION_LIMITS),
      transcribeOnComputer(me, "whisper-large-v3-turbo", [], audio, MIC_LIMITS),
    ];
    for (const said of ["mic", "captions", "library"]) {
      const job = (await claim()).job!;
      await app.request(`/api/devices/relay/transcribe/${job.id}`, json({ words: [{ text: said, start: 0, end: 1 }], language: "en" }, pc.token));
    }
    const heard = await Promise.all(asked);
    expect(heard.map((h) => h.words[0]!.text)).toEqual(["library", "captions", "mic"]);
  });
});
