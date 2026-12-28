import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const dir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "library-transcribe-"));
process.env.DATA_DIR = dir;
delete process.env.APP_SECRET; // the solo install: "local" is the admin, served by the server's key
process.env.DEEPGRAM_API_KEY = "dg-test";
// the speech model is not loaded in a test: this stands in for it, and says which runs reached it
const heard: string[] = [];
vi.mock("../lib/device-transcribe", async (real) => ({
  ...(await real<typeof import("../lib/device-transcribe")>()),
  transcribeOnDevice: async (_file: string, key: string) => {
    heard.push(key);
    return { words: [{ text: "Tere,", start: 0.2, end: 0.5 }, { text: "Tiny", start: 0.6, end: 0.9 }, { text: "Acrobatics.", start: 2.4, end: 3 }], language: "et" };
  },
}));
const { ffmpegCommand } = await import("../ffmpeg-runtime");
const { LOCAL_USER } = await import("../users");
const { transcribeWav } = await import("../transcribe");
const { openLibraryDb } = await import("./db");
const { NeedsKey, saveTranscript, segmentsOf, transcribeRoute, transcribeVersion, wordsOf } = await import("./transcribe");

const wav = path.join(dir, "speech.wav");
const db = openLibraryDb(path.join(dir, "library.db"));
const urls: string[] = [];

beforeAll(() => {
  execFileSync(ffmpegCommand(), ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=duration=1", "-ac", "1", "-ar", "16000", wav]);
  db.exec(`INSERT INTO libraries (id, workspace_id, name, storage_kind, created_at) VALUES ('lib_1', 'ws_1', 'L', 'local', 0);
    INSERT INTO assets (id, library_id, kind, title, created_by, created_at) VALUES ('ast_1', 'lib_1', 'video', 'Take', 'local', 0);
    INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at)
      VALUES ('ver_1', 'ast_1', 1, 'k', 1, 'x', 'ready', 'local', 0);`);
  vi.stubGlobal("fetch", async (url: string) => {
    urls.push(String(url));
    const words = [
      { word: "so", punctuated_word: "So", start: 0.1, end: 0.3, confidence: 0.9 },
      { word: "um", punctuated_word: "um", start: 0.35, end: 0.5, confidence: 0.8 },
      { word: "so", punctuated_word: "so", start: 0.6, end: 0.8, confidence: 0.95 },
    ];
    return Response.json({ results: { channels: [{ alternatives: [{ words }] }], utterances: [{ start: 0, end: 1 }] } });
  });
});
afterEach(() => {
  urls.length = 0;
  heard.length = 0;
  process.env.DEEPGRAM_API_KEY = "dg-test";
  delete process.env.CT_LOCAL;
  delete process.env.CT_MODE;
});
afterAll(() => {
  vi.unstubAllGlobals();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("library transcripts with words", () => {
  it("Caption Studio's request is unchanged: no filler words unless asked", async () => {
    await transcribeWav(new Uint8Array(100), LOCAL_USER);
    await transcribeWav(new Uint8Array(100), LOCAL_USER, { fillers: true });
    expect(urls[0]).not.toMatch(/filler_words/);
    expect(urls[1]).toMatch(/&filler_words=true/);
  });

  it("the library's transcribe asks for fillers and keeps every word with its timing", async () => {
    await transcribeVersion(db, "ver_1", wav, "local", dir);
    expect(urls[0]).toMatch(/&filler_words=true/);
    expect(wordsOf(db, "ver_1")).toEqual([
      { w: "So", s: 0.1, e: 0.3, c: 0.9 },
      { w: "um", s: 0.35, e: 0.5, c: 0.8 },
      { w: "so", s: 0.6, e: 0.8, c: 0.95 },
    ]);
    expect(segmentsOf(db, "ver_1")).toEqual([{ start: 0.1, end: 0.8, text: "So um so" }]);
  });

  it("a misheard spelling of several words is rewritten in what Deepgram wrote, as with every engine", async () => {
    const { writeVoicePrefs } = await import("../lib/speech");
    writeVoicePrefs("local", { words: [{ term: "So-so", soundsLike: ["so um so"] }] });
    try {
      await transcribeVersion(db, "ver_1", wav, "local", dir);
      expect(segmentsOf(db, "ver_1")).toEqual([{ start: 0.1, end: 0.8, text: "So-so" }]);
    } finally {
      writeVoicePrefs("local", { words: [] });
    }
  });

  it("a key goes ahead of this computer's built-in model, which is used once picked; with no key, only a server on its owner's computer transcribes by itself", async () => {
    const { writeVoicePrefs } = await import("../lib/speech");
    process.env.CT_LOCAL = "1";
    expect(transcribeRoute("local")).toEqual({ provider: "deepgram", key: "dg-test" });
    writeVoicePrefs("local", { stt: { per: { transcripts: { engine: "local" } } } });
    expect(transcribeRoute("local")).toEqual({ provider: "device" });
    writeVoicePrefs("local", { stt: { per: { transcripts: null } } });
    delete process.env.DEEPGRAM_API_KEY;
    expect(transcribeRoute("local")).toEqual({ provider: "device" });
    process.env.CT_MODE = "hosted";
    expect(() => transcribeRoute("local")).toThrow(NeedsKey);
    delete process.env.CT_MODE;
    delete process.env.CT_LOCAL;
    expect(() => transcribeRoute("local")).toThrow(NeedsKey);
  });

  it("with no key on the person's own computer, the transcript is made there: words with their times, the language heard", async () => {
    delete process.env.DEEPGRAM_API_KEY;
    process.env.CT_LOCAL = "1";
    await transcribeVersion(db, "ver_1", wav, "local", dir);
    expect(urls).toEqual([]); // nothing left this computer
    expect(heard).toEqual(["ver_1"]);
    expect(wordsOf(db, "ver_1")).toEqual([
      { w: "Tere,", s: 0.2, e: 0.5 },
      { w: "Tiny", s: 0.6, e: 0.9 },
      { w: "Acrobatics.", s: 2.4, e: 3 },
    ]);
    expect(segmentsOf(db, "ver_1")).toEqual([
      { start: 0.2, end: 0.9, text: "Tere, Tiny" },
      { start: 2.4, end: 3, text: "Acrobatics." },
    ]);
    expect(db.prepare("SELECT provider, language FROM transcripts WHERE version_id = 'ver_1'").get()).toEqual({ provider: "device", language: "et" });
  });

  it("a transcript saved without words reads back as null words", () => {
    saveTranscript(db, "ver_1", "openai", "en", [{ start: 0, end: 1, text: "hi" }]);
    expect(wordsOf(db, "ver_1")).toBeNull();
    expect(wordsOf(db, "ver_none")).toBeNull();
  });

  it("hearSound sends the workspace's video language when no edit language override is set", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const { libraryDb } = await import("./db");
    const { hearSound } = await import("./transcribe");
    const projects = path.join(dir, "workshop", "projects");
    mkdirSync(projects, { recursive: true });
    writeFileSync(path.join(projects, "ws_fi.json"), JSON.stringify({ id: "ws_fi", owner: "local", name: "Tiny Acrobatics", createdAt: 1, updatedAt: 1, languages: ["fi"] }));
    libraryDb().exec(`
      INSERT OR REPLACE INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES ('lib_fi', 'local', 'FI', 'local', '{"projectId":"ws_fi"}', 0);
      INSERT OR REPLACE INTO assets (id, library_id, kind, title, created_by, created_at) VALUES ('ast_fi', 'lib_fi', 'video', 'Take', 'local', 0);
      INSERT OR REPLACE INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at) VALUES ('ver_fi', 'ast_fi', 1, 'k', 1, 'x', 'ready', 'local', 0);
    `);
    await hearSound("ver_fi", "local", wav);
    expect(urls[0]).toMatch(/language=fi/);
  });

  it("distinguishes a temporary OpenAI limit from a quota code at the end of the response", async () => {
    const { openaiTranscribe } = await import("./transcribe");
    vi.stubGlobal("fetch", async () => Response.json({ error: { message: "Slow down" } }, { status: 429 }));
    await expect(openaiTranscribe(wav, "test")).rejects.toMatchObject({ reason: "rate-limit" });
    vi.stubGlobal("fetch", async () => Response.json({ error: { message: "x".repeat(210), code: "insufficient_quota" } }, { status: 429 }));
    await expect(openaiTranscribe(wav, "test")).rejects.toMatchObject({ reason: "out-of-credit", message: expect.stringContaining("OpenAI") });
  });

  it("openaiTranscribe chunks audio larger than the byte threshold and stitches timestamps with offsets", async () => {
    const { execFileSync } = await import("node:child_process");
    const { ffmpegCommand } = await import("../ffmpeg-runtime");
    const { openaiTranscribe } = await import("./transcribe");
    const m4a = path.join(dir, "long.m4a");
    execFileSync(ffmpegCommand(), ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=6", "-c:a", "aac", "-b:a", "32k", m4a]);
    let calls = 0;
    vi.stubGlobal("fetch", async () => {
      calls++;
      return Response.json({
        duration: 2,
        language: "et",
        segments: [{ start: 0.1, end: 1.5, text: `part ${calls}` }],
        words: [{ word: `w${calls}`, start: 0.2, end: 0.6 }],
      });
    });
    // Force chunking with a small maxBytes threshold (file is ~25 KB)
    const res = await openaiTranscribe(m4a, "sk-test", ["et"], "local", 12_000);
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(res.language).toBe("et");
    expect(res.segments[0]).toEqual({ start: 0.1, end: 1.5, text: "part 1" });
    expect(res.segments[1]).toEqual({ start: 2.1, end: 3.5, text: "part 2" });
    expect(res.words[1]).toEqual({ w: "w2", s: 2.2, e: 2.6 });
  });

  it("cutSound mixes multiple decodable audio tracks so speech on track 2 is preserved", async () => {
    const { execFileSync } = await import("node:child_process");
    const { readFileSync } = await import("node:fs");
    const { ffmpegCommand } = await import("../ffmpeg-runtime");
    const { cutSound, soundArgs } = await import("./transcribe");
    const dual = path.join(dir, "dual-track.mp4");
    const mixed = path.join(dir, "dual-mixed.wav");
    // Track 0: silent mic; Track 1: 440 Hz tone (e.g. guest/system audio)
    execFileSync(ffmpegCommand(), [
      "-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", "testsrc=size=64x64:rate=10:duration=1",
      "-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono:d=1",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=16000:duration=1",
      "-map", "0:v:0", "-map", "1:a:0", "-map", "2:a:0",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", dual,
    ]);
    await cutSound(mixed, dual, soundArgs(true));
    const buf = readFileSync(mixed);
    // Find peak PCM sample after the 44-byte WAV header: must be loud (from track 2), not silent!
    let peak = 0;
    for (let i = 44; i + 1 < buf.length; i += 2) peak = Math.max(peak, Math.abs(buf.readInt16LE(i)));
    expect(peak).toBeGreaterThan(5000);
  });

  it("askVersionIn and heardForEditor survive a restart and reconcileTranscribeAsks prunes deleted versions", async () => {
    const { askVersionIn, heardForEditor, reconcileTranscribeAsks, reloadTranscribeAsks } = await import("./transcribe");
    askVersionIn.set("ver_1", { by: "local", languages: ["et", "en"] });
    askVersionIn.set("ver_missing", { by: "local", languages: ["fi"] });
    heardForEditor.add("ver_1");

    // Simulate process restart by clearing in-memory state and hydrating from disk
    reloadTranscribeAsks();
    expect(askVersionIn.get("ver_1")).toEqual({ by: "local", languages: ["et", "en"] });
    expect(askVersionIn.get("ver_missing")).toEqual({ by: "local", languages: ["fi"] });
    expect(heardForEditor.has("ver_1")).toBe(true);

    // Reconciliation removes asks whose asset_version no longer exists in DB
    const removed = reconcileTranscribeAsks(db);
    expect(removed).toBe(1);
    reloadTranscribeAsks();
    expect(askVersionIn.get("ver_1")).toEqual({ by: "local", languages: ["et", "en"] });
    expect(askVersionIn.has("ver_missing")).toBe(false);
    expect(heardForEditor.has("ver_1")).toBe(true);

    askVersionIn.delete("ver_1");
    heardForEditor.delete("ver_1");
  });
});
