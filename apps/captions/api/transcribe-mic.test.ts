import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const dir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "transcribe-mic-"));
process.env.DATA_DIR = dir;
delete process.env.APP_SECRET; // the solo install: "local" is the admin, served by the server's keys
delete process.env.CT_LOCAL;
const { ffmpegCommand } = await import("./ffmpeg-runtime");
const { LOCAL_USER } = await import("./users");
const { transcribeApp } = await import("./transcribe");
const { writeVoicePrefs } = await import("./lib/speech");
type AuthVars = import("./auth").AuthVars;

const app = new Hono<{ Variables: AuthVars }>();
app.use("*", async (c, next) => (c.set("user", LOCAL_USER), next()));
app.route("/", transcribeApp);

/** What the phone sends: AAC in m4a, 16 kHz mono. */
const m4a = path.join(dir, "phone.m4a");
const say = () => app.request("/mic", { method: "POST", headers: { "content-type": "audio/mp4" }, body: readFileSync(m4a) });

/** Deepgram and OpenAI as they answer; each request's address and content type are kept. */
function engines() {
  const asked: { url: string; type: string | null }[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    asked.push({ url: String(url), type: new Headers(init.headers).get("content-type") });
    if (String(url).includes("deepgram")) {
      const words = [
        { word: "hello", punctuated_word: "Hello,", start: 0.1, end: 0.4 },
        { word: "um", punctuated_word: "um", start: 0.5, end: 0.6 },
        { word: "world", punctuated_word: "world.", start: 0.7, end: 1 },
      ];
      return Response.json({ results: { channels: [{ alternatives: [{ words }] }] } });
    }
    return Response.json({ language: "estonian", segments: [{ start: 0, end: 1, text: " Tere, maailm." }], words: [] });
  });
  return asked;
}

beforeAll(() => {
  execFileSync(ffmpegCommand(), ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=duration=1", "-ac", "1", "-ar", "16000", "-c:a", "aac", m4a]);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("POST /api/transcribe/mic: talking to the assistant", () => {
  it("a phone's m4a is written down by Deepgram as WAV, in the person's language, ums left out", async () => {
    vi.stubEnv("DEEPGRAM_API_KEY", "dg-test");
    vi.stubEnv("OPENAI_API_KEY", "");
    writeVoicePrefs(LOCAL_USER.username, { languages: ["en"], stt: { per: { mic: null } } });
    const asked = engines();
    const res = await say();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ text: "Hello, um world.", language: "en", engine: "deepgram" });
    expect(asked).toHaveLength(1);
    expect(asked[0].type).toBe("audio/wav");
    expect(asked[0].url).toMatch(/language=en/);
    expect(asked[0].url).not.toMatch(/filler_words/);
  });

  it("the engine chosen for the mic wins over the default", async () => {
    vi.stubEnv("DEEPGRAM_API_KEY", "dg-test");
    vi.stubEnv("OPENAI_API_KEY", "sk-test");
    writeVoicePrefs(LOCAL_USER.username, { stt: { per: { mic: { engine: "openai" } } } });
    const asked = engines();
    const res = await say();
    expect(await res.json()).toEqual({ text: "Tere, maailm.", language: "estonian", engine: "openai" });
    expect(asked.map((a) => a.url)).toEqual([expect.stringMatching(/\/audio\/transcriptions$/)]);
  });

  it("with no engine it answers what to add, and nothing is sent anywhere", async () => {
    vi.stubEnv("DEEPGRAM_API_KEY", "");
    vi.stubEnv("OPENAI_API_KEY", "");
    writeVoicePrefs(LOCAL_USER.username, { stt: { per: { mic: { engine: "deepgram" } } } });
    const asked = engines();
    const res = await say();
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ error: "Add a Deepgram or OpenAI key in Settings → API keys, or put a speech model on one of your computers.", code: "SPEECH", reason: "missing-key" });
    expect(asked).toEqual([]);
  });

  it("a key the service refuses is a reason, never the service's own text", async () => {
    vi.stubEnv("DEEPGRAM_API_KEY", "dg-test");
    vi.stubEnv("OPENAI_API_KEY", "");
    writeVoicePrefs(LOCAL_USER.username, { stt: { per: { mic: null } } });
    vi.stubGlobal("fetch", async () => new Response("INVALID_AUTH secret detail", { status: 401 }));
    const res = await say();
    expect(res.status).toBe(422);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({ error: "Deepgram rejected the key. Check it in Settings → API keys.", code: "SPEECH", reason: "rejected-key", engine: "deepgram" });
    expect(JSON.stringify(body)).not.toMatch(/INVALID_AUTH|401/);
  });

  it("handles a crafted WAV with sampleRate=0 without hanging, and caps oversized uploads with 413", async () => {
    vi.stubEnv("DEEPGRAM_API_KEY", "dg-test");
    vi.stubEnv("OPENAI_API_KEY", "");
    writeVoicePrefs(LOCAL_USER.username, { languages: ["en"], stt: { per: { mic: null } } });
    const asked = engines();
    // Construct a RIFF/WAVE with a valid "fmt " chunk whose sampleRate is 0 and large enough data chunk
    const { wavWrap, transcribeWav } = await import("./transcribe");
    const bad = wavWrap(new Uint8Array(4000), 16000);
    new DataView(bad.buffer, bad.byteOffset, bad.byteLength).setUint32(24, 0, true); // sampleRate = 0
    const res = await transcribeWav(bad, LOCAL_USER);
    expect("words" in res).toBe(true);
    expect(asked.length).toBeGreaterThanOrEqual(1);

    const big = await app.request("/", {
      method: "POST",
      headers: { "content-type": "audio/wav", "content-length": String(101 * 1024 * 1024) },
      body: new Uint8Array(16),
    });
    expect(big.status).toBe(413);
  });
});

