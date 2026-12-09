import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

const dir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "transcribe-openai-only-"));
process.env.DATA_DIR = dir;
delete process.env.APP_SECRET; // one person's own install: every request is the local admin
delete process.env.CT_LOCAL;
vi.mock("./plugins.gen", () => ({ serverPlugins: [] }));

const app = (await import("./boot")).default;
const { LOCAL_USER } = await import("./users");
const { writeVoicePrefs } = await import("./lib/speech");
const { captionEngine } = await import("./captions-job");

/** A second of silence as the page sends it: a 16 kHz mono 16-bit WAV. */
const wav = Buffer.alloc(44 + 32_000);
wav.write("RIFF", 0);
wav.writeUInt32LE(36 + 32_000, 4);
wav.write("WAVEfmt ", 8);
wav.writeUInt32LE(16, 16);
wav.writeUInt16LE(1, 20);
wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(16000, 24);
wav.writeUInt32LE(32000, 28);
wav.writeUInt16LE(2, 32);
wav.writeUInt16LE(16, 34);
wav.write("data", 36);
wav.writeUInt32LE(32_000, 40);
const transcribe = () => app.request("/api/transcribe", { method: "POST", headers: { "content-type": "audio/wav" }, body: wav });
const available = async () => (await app.request("/api/transcribe/available")).json();

/** Deepgram and OpenAI as they answer; the hosts asked. */
function services() {
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    asked.push(new URL(String(url)).host);
    if (String(url).includes("deepgram")) return Response.json({ results: { channels: [{ alternatives: [{ words: [{ word: "hello", punctuated_word: "Hello.", start: 0.1, end: 0.5 }] }] }] } });
    return Response.json({ language: "en", duration: 1, segments: [{ start: 0, end: 1, text: " From OpenAI" }], words: [{ word: "From", start: 0.1, end: 0.3 }, { word: "OpenAI", start: 0.3, end: 0.8 }] });
  });
  return asked;
}
const keys = (deepgram: string, openai: string) => {
  vi.stubEnv("DEEPGRAM_API_KEY", deepgram);
  vi.stubEnv("OPENAI_API_KEY", openai);
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("captions with no engine picked follow Settings → AI → Voice", () => {
  it("an account with only an OpenAI key: OpenAI is the engine offered, and it writes the captions", async () => {
    keys("", "oa-test");
    const asked = services();
    // the one engine, named, and not offered a second time
    expect(await available()).toEqual({ available: true, allowed: true, engine: "openai/whisper-1" });
    const res = await transcribe();
    expect(res.status).toBe(200);
    expect(((await res.json()) as { words: unknown[] }).words).toEqual([{ text: "From", start: 0.1, end: 0.3 }, { text: "OpenAI", start: 0.3, end: 0.8 }]);
    expect(asked).toEqual(["api.openai.com"]);
    // captions the server makes by itself (the assistant's) take the same road
    expect(captionEngine(LOCAL_USER)).toEqual({ engine: "cloud" });
  });

  it("both keys: Deepgram as before, and OpenAI once the Captions row is set to it", async () => {
    keys("dg-test", "oa-test");
    const asked = services();
    expect(await available()).toMatchObject({ engine: "deepgram/nova-3", engines: ["openai/whisper-1"] });
    await transcribe();
    writeVoicePrefs(LOCAL_USER.username, { stt: { per: { captions: { engine: "openai" } } } });
    expect(await available()).toMatchObject({ engine: "openai/whisper-1", engines: ["deepgram/nova-3"] });
    await transcribe();
    expect(asked).toEqual(["api.deepgram.com", "api.openai.com"]);
    writeVoicePrefs(LOCAL_USER.username, { stt: { per: { captions: null } } });
  });

  it("no key at all: the engine is offered locked, with the key to add, and the server's own captions are refused", async () => {
    keys("", "");
    const a = (await available()) as { available: boolean; why?: string; engine: string };
    expect(a).toMatchObject({ available: false, engine: "deepgram/nova-3" });
    expect(a.why).toMatch(/Deepgram/);
    expect(await (await transcribe()).json()).toMatchObject({ code: "SPEECH", reason: "missing-key", engine: "deepgram" });
    expect(captionEngine(LOCAL_USER)).toHaveProperty("refused");
  });
});
